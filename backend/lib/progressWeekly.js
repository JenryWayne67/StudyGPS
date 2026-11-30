const { ymd, wallClock } = require('./wallClock');

function localDay(instant, timeZone) {
  const date = new Date(instant);
  if (Number.isNaN(date.getTime())) return null;
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(date).map((p) => [p.type, p.value]));
    return `${parts.year}-${parts.month}-${parts.day}`;
  } catch (_) {
    return date.toISOString().slice(0, 10);
  }
}

function weekStart(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(day || ''))) return null;
  const date = new Date(`${day}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== day) return null;
  const weekday = date.getUTCDay();
  return ymd(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate() - (weekday === 0 ? 6 : weekday - 1));
}

function minutes(clock) {
  const [h, m] = String(clock).split(':').map(Number);
  return h * 60 + m;
}

function isDue(block, currentDay, todayMinutes) {
  if (block.date > currentDay) return false;
  if (block.date === currentDay) return minutes(block.start_time) <= todayMinutes;
  const yesterday = ymd(...currentDay.split('-').map(Number).map((n, i) => i === 2 ? n - 1 : n));
  if (block.date === yesterday && minutes(block.start_time) >= 1440) {
    return minutes(block.start_time) <= todayMinutes + 1440;
  }
  return true;
}

async function weeklyProgress(db, userId, requestedWeek, now = new Date()) {
  const pref = await db.prepare(`SELECT timezone FROM user_preferences WHERE user_id = ?`).get(userId);
  const timeZone = pref && pref.timezone || 'UTC';
  const userClock = wallClock(timeZone, now);
  const currentDay = userClock.today;
  const start = weekStart(requestedWeek || currentDay);
  if (!start) throw new RangeError('week must be a valid YYYY-MM-DD date');
  const end = ymd(...start.split('-').map(Number).map((n, i) => i === 2 ? n + 6 : n));
  const daily = Array.from({ length: 7 }, (_, i) => ({ date: ymd(...start.split('-').map(Number).map((n, j) => j === 2 ? n + i : n)), planned_minutes: 0, studied_minutes: 0 }));
  const byDate = new Map(daily.map((d) => [d.date, d]));

  const liveStudy = await db.prepare(`SELECT ss.id, ss.actual_minutes, ss.end_time, c.name AS course_name, s.title AS task_name
    FROM study_sessions ss JOIN tasks t ON t.id = ss.task_id JOIN sections s ON s.id = t.section_id
    JOIN courses c ON c.id = s.course_id WHERE c.user_id = ?`).all(userId);
  const oldStudy = await db.prepare(`SELECT source_id AS id, actual_minutes, end_time, course_name, task_name
    FROM progress_study_history WHERE user_id = ?`).all(userId);
  const courses = new Map();
  let studiedMinutes = 0;
  for (const row of [...liveStudy, ...oldStudy]) {
    const day = localDay(row.end_time, timeZone);
    if (!byDate.has(day)) continue;
    const amount = Math.max(0, Number(row.actual_minutes) || 0);
    byDate.get(day).studied_minutes += amount;
    studiedMinutes += amount;
    courses.set(row.course_name, (courses.get(row.course_name) || 0) + amount);
  }

  const livePlan = await db.prepare(`SELECT sch.id, sch.date, sch.start_time, sch.end_time, sch.completed, sch.completed_at,
    c.name AS course_name, s.title AS task_name, NULL AS archived_at
    FROM schedules sch JOIN tasks t ON t.id = sch.task_id JOIN sections s ON s.id = t.section_id
    JOIN courses c ON c.id = s.course_id WHERE c.user_id = ? AND sch.date BETWEEN ? AND ?`).all(userId, start, end);
  const oldPlan = await db.prepare(`SELECT source_id AS id, date, start_time, end_time, completed, completed_at, course_name, task_name, archived_at
    FROM progress_schedule_history WHERE user_id = ? AND date BETWEEN ? AND ?`).all(userId, start, end);
  const blocks = new Map();
  for (const row of [...oldPlan, ...livePlan]) {
    // A future plan that was replaced before its day arrived was never due.
    if (row.archived_at && !row.completed) {
      const archived = new Date(row.archived_at);
      const archivedDay = localDay(archived, timeZone);
      const archivedClock = wallClock(timeZone, archived).nowMinutes;
      if (archivedDay < row.date || (archivedDay === row.date && archivedClock < minutes(row.start_time))) continue;
    }
    const key = `${row.date}|${row.start_time}|${row.end_time}`;
    const block = blocks.get(key) || { date: row.date, start_time: row.start_time, end_time: row.end_time, completed: true, tasks: [] };
    block.completed = block.completed && Boolean(row.completed);
    block.tasks.push(row.task_name);
    blocks.set(key, block);
  }
  let plannedMinutes = 0, dueSessions = 0, completedSessions = 0;
  const sessions = [...blocks.values()].sort((a, b) => `${a.date}${a.start_time}`.localeCompare(`${b.date}${b.start_time}`));
  for (const block of sessions) {
    const duration = Math.max(0, minutes(block.end_time) - minutes(block.start_time));
    plannedMinutes += duration;
    byDate.get(block.date).planned_minutes += duration;
    // A finished block belongs in the count immediately, even if the student
    // completed it before its planned start time.
    block.due = block.completed || isDue(block, currentDay, userClock.nowMinutes);
    if (block.due) {
      dueSessions++;
      if (block.completed) completedSessions++;
    }
  }

  const liveCompleted = await db.prepare(`SELECT t.id, t.completed_at FROM tasks t JOIN sections s ON s.id = t.section_id JOIN courses c ON c.id = s.course_id WHERE c.user_id = ? AND t.completed_at IS NOT NULL`).all(userId);
  const oldCompleted = await db.prepare(`SELECT source_id AS id, completed_at FROM progress_task_history WHERE user_id = ? AND completed_at IS NOT NULL`).all(userId);
  const finished = new Set([...liveCompleted, ...oldCompleted].filter((r) => byDate.has(localDay(r.completed_at, timeZone))).map((r) => r.id));
  const dueSoon = await db.prepare(`SELECT COUNT(*) AS n FROM tasks t JOIN sections s ON s.id = t.section_id
    JOIN courses c ON c.id = s.course_id LEFT JOIN materials m ON m.id = s.material_id
    WHERE c.user_id = ? AND t.status != 'Completed' AND COALESCE(t.deadline, m.deadline) BETWEEN ? AND ?`).get(userId, currentDay, ymd(...currentDay.split('-').map(Number).map((n, i) => i === 2 ? n + 7 : n)));
  return { start, end, time_zone: timeZone, studied_minutes: studiedMinutes, planned_minutes: plannedMinutes,
    due_sessions: dueSessions, completed_sessions: completedSessions, tasks_finished: finished.size, due_soon: Number(dueSoon.n) || 0,
    daily, sessions, courses: [...courses].map(([name, studied_minutes]) => ({ name, studied_minutes })) };
}

module.exports = { weeklyProgress, weekStart, localDay };
