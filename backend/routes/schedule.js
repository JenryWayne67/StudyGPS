// backend/routes/schedule.js
//
// Wires dashboard.html/schedule.html to a REAL generated study schedule.
// All the actual scheduling logic (task prioritization, session-length
// chunking, page-range splitting across parts) lives in cpp_engine/
// scheduler.cpp - this route only gathers this user's real tasks +
// their study-time preferences, pipes them into that C++ engine (same
// stdin/stdout CLI pattern as sectionTaskManager.js's runSectionTaskManager),
// and stores what comes back. No scheduling math happens in JS.

const express = require('express');
const { requireAuth } = require('../middleware/requireAuth');
const { rateLimit } = require('../lib/rateLimit');
const { db } = require('../lib/db');
const { planMove, planReflow, slotsAroundHeld } = require('../lib/reflowSchedule');
const { validateDaySchedule } = require('./preferences');
const {
    parseDaySchedule,
    timeToMinutes,
    minutesToTime,
    formatDate,
    readClock,
    buildSlotsAndDateMap,
    runScheduler,
    isHeldSession,
    remainingTask
} = require('../lib/scheduling');

const router = express.Router();

// Each generation runs the C++ scheduler; plenty for normal use, but stops
// one account from keeping the engine busy for everyone else.
const generateLimiter = rateLimit({
    windowMs: 5 * 60 * 1000,
    max: 30,
    keyPrefix: 'schedule-generate',
    message: 'The schedule was regenerated many times just now. Please wait a few minutes.'
});

router.use(requireAuth);

const DEFAULT_PREFERENCES = {
    study_days: 'Monday,Tuesday,Wednesday,Thursday,Friday',
    preferred_start: '18:00',
    preferred_end: '21:00',
    day_schedule: {},
    session_length: 50,
    break_length: 10,
    max_daily_minutes: 120
};

async function getPreferences(userId) {
    const row = await db.prepare(`
        SELECT study_days, preferred_start, preferred_end, day_schedule, session_length, break_length, max_daily_minutes
        FROM user_preferences
        WHERE user_id = ?
    `).get(userId);

    if (!row) return { ...DEFAULT_PREFERENCES };

    return {
        study_days: row.study_days ?? DEFAULT_PREFERENCES.study_days,
        preferred_start: row.preferred_start || DEFAULT_PREFERENCES.preferred_start,
        preferred_end: row.preferred_end || DEFAULT_PREFERENCES.preferred_end,
        day_schedule: parseDaySchedule(row.day_schedule),
        session_length: row.session_length || DEFAULT_PREFERENCES.session_length,
        break_length: row.break_length ?? DEFAULT_PREFERENCES.break_length,
        max_daily_minutes: row.max_daily_minutes || DEFAULT_PREFERENCES.max_daily_minutes
    };
}

const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const CLOCK_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
function normalizeScheduleSettings(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        !Array.isArray(input.study_days) || input.study_days.some(d => !DAY_NAMES.includes(d)) ||
        new Set(input.study_days).size !== input.study_days.length ||
        !CLOCK_TIME.test(input.preferred_start) || !CLOCK_TIME.test(input.preferred_end) ||
        input.preferred_start === input.preferred_end || !validateDaySchedule(input.day_schedule)) {
        throw new Error('Check the study days and available times.');
    }
    const sessionLength = Number(input.session_length);
    const breakLength = Number(input.break_length);
    const dailyMinutes = Number(input.max_daily_minutes);
    if (!Number.isInteger(sessionLength) || sessionLength < 10 || sessionLength > 180 ||
        !Number.isInteger(breakLength) || breakLength < 0 || breakLength > 60 ||
        !Number.isInteger(dailyMinutes) || dailyMinutes < 1 || dailyMinutes > 960) {
        throw new Error('Check the session length, break length, and daily target.');
    }
    return {
        study_days: input.study_days.join(','),
        preferred_start: input.preferred_start,
        preferred_end: input.preferred_end,
        day_schedule: input.day_schedule,
        session_length: sessionLength,
        break_length: breakLength,
        max_daily_minutes: dailyMinutes
    };
}

// Real, pending tasks for this user, joined with their section (for
// name/pages/estimated minutes/difficulty) - exactly what the scheduler
// needs, nothing invented.
async function getPendingTasks(userId) {
    return db.prepare(`
        SELECT
            t.id,
            t.priority,
            -- A PDF's deadline (set on the Materials page) applies to all of
            -- its sections unless a task has its own. Previously only the
            -- task's own deadline was read, so PDF deadlines were ignored.
            COALESCE(t.deadline, m.deadline) AS deadline,
            s.title,
            s.start_page,
            s.end_page,
            s.estimated_minutes,
            s.difficulty,
            s.material_id,
            s.minutes_customized,
            s.course_id
        FROM tasks t
        JOIN sections s ON s.id = t.section_id
        JOIN courses c ON c.id = s.course_id
        LEFT JOIN materials m ON m.id = s.material_id
        WHERE c.user_id = ? AND t.status != 'Completed'
        ORDER BY t.priority DESC
    `).all(userId);
}

// ==========================================
// POST /api/schedule/generate
// Regenerate this user's schedule from their real pending tasks and
// study-time preferences. Idempotent: only replaces THIS user's own
// schedule rows.
// ==========================================
router.post('/generate', generateLimiter, async (req, res) => {
    try {
        const userId = req.user.id;
        const [storedPreferences, tasks] = await Promise.all([getPreferences(userId), getPendingTasks(userId)]);
        const settingsRequested = req.body && req.body.preferences !== undefined;
        let preferences;
        try {
            preferences = settingsRequested ? normalizeScheduleSettings(req.body.preferences) : storedPreferences;
        } catch (error) {
            return res.status(400).json({ success: false, error: error.message });
        }
        const clock = readClock(req.body);
        const { slots, dateByDayIndex } = buildSlotsAndDateMap(preferences, clock);
        const existing = await db.prepare(`SELECT sch.id, sch.task_id, sch.date, sch.start_time, sch.end_time, sch.start_page, sch.end_page, sch.completed, sch.fixed, t.status AS task_status
            FROM schedules sch JOIN tasks t ON t.id = sch.task_id JOIN sections s ON s.id = t.section_id
            JOIN courses c ON c.id = s.course_id WHERE c.user_id = ?`).all(userId);
        const today = clock.today.getFullYear() + '-' + String(clock.today.getMonth() + 1).padStart(2, '0') + '-' + String(clock.today.getDate()).padStart(2, '0');
        const releaseIds = req.body && req.body.release_ids;
        const release = new Set(Array.isArray(releaseIds) ? releaseIds.map(Number) : []);
        if (releaseIds !== undefined && (!Array.isArray(releaseIds) || !release.size ||
            release.size !== releaseIds.length || [...release].some(id => !Number.isInteger(id) || id <= 0))) {
            return res.status(400).json({ success: false, error: 'Choose one complete pinned session to replan.' });
        }
        if (release.size) {
            const selected = existing.filter(r => release.has(Number(r.id)));
            if (selected.length !== release.size || selected.some(r => !r.fixed || r.completed || r.task_status === 'Completed' ||
                r.date < today || (r.date === today && timeToMinutes(r.start_time) <= clock.nowMinutes))) {
                return res.status(409).json({ success: false, error: 'Only a future pinned session can be replanned.' });
            }
            for (const row of selected) {
                if (existing.some(other => other.date === row.date && other.start_time === row.start_time &&
                    other.end_time === row.end_time && !release.has(Number(other.id)))) {
                    return res.status(400).json({ success: false, error: 'Select the whole pinned session.' });
                }
            }
        }
        const keep = existing.filter(r => !release.has(Number(r.id)) && isHeldSession(r, today, clock.nowMinutes));
        const reflowChanges = planReflow(keep, preferences, clock);
        const reflowById = new Map(reflowChanges.flatMap(change => change.ids.map(id => [id, change])));
        const adjustedKeep = keep.map(row => ({ ...row, ...(reflowById.get(row.id) || {}) }));
        const futureHeld = adjustedKeep.filter(r => r.date > today || (r.date === today && timeToMinutes(r.start_time) > clock.nowMinutes));
        const toGenerate = tasks.map(t => remainingTask(t, keep)).filter(Boolean);
        const freeSlots = slotsAroundHeld(slots, futureHeld, dateByDayIndex, preferences.break_length);
        const { sessions, warnings, unscheduledMinutes, deadlineShortfallMinutes } = toGenerate.length
            ? await runScheduler({ preferences, tasks: toGenerate, slots: freeSlots, today: clock.today })
            : { sessions: [], warnings: [], unscheduledMinutes: 0, deadlineShortfallMinutes: 0 };
        const taskById = new Map(tasks.map(task => [Number(task.id), task]));
        const lateHeld = new Map();
        for (const row of adjustedKeep) {
            const task = taskById.get(Number(row.task_id));
            if (!task?.deadline || row.completed) continue;
            const due = String(task.deadline).slice(0, 10);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) continue;
            const previous = new Date(`${due}T00:00:00`);
            previous.setDate(previous.getDate() - 1);
            const crossesDueDate = row.date === formatDate(previous) && timeToMinutes(row.end_time) > 1440;
            if (row.date >= due || crossesDueDate) {
                lateHeld.set(`${row.task_id}|${row.date}|${row.start_time}|${row.end_time}`, { row, task });
            }
        }
        let heldDeadlineRiskMinutes = 0;
        for (const { row, task } of lateHeld.values()) {
            heldDeadlineRiskMinutes += timeToMinutes(row.end_time) - timeToMinutes(row.start_time);
            warnings.push(`Pinned or already-started session for ${task.title} is on or after its deadline.`);
        }

        const replace = db.transaction(async (tx) => {
            if (settingsRequested) {
                const saved = await tx.prepare(`SELECT id FROM user_preferences WHERE user_id = ?`).get(userId);
                const args = [preferences.study_days, preferences.preferred_start, preferences.preferred_end,
                    JSON.stringify(preferences.day_schedule), preferences.session_length,
                    preferences.break_length, preferences.max_daily_minutes];
                if (saved) {
                    await tx.prepare(`UPDATE user_preferences SET study_days = ?, preferred_start = ?, preferred_end = ?,
                        day_schedule = ?, session_length = ?, break_length = ?, max_daily_minutes = ? WHERE id = ?`)
                        .run(...args, saved.id);
                } else {
                    await tx.prepare(`INSERT INTO user_preferences
                        (user_id, study_days, preferred_start, preferred_end, day_schedule, session_length, break_length, max_daily_minutes)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(userId, ...args);
                }
            }
            // Keep past/completed/fixed blocks; rebuild the rest at the
            // current session length so a 60-minute setting is not stuck
            // showing old 50-minute leftovers of the same task.
            const keepIds = new Set(keep.map(r => r.id));
            const replaceIds = existing.filter(r => !keepIds.has(r.id)).map(r => r.id);
            if (replaceIds.length) await tx.prepare(`DELETE FROM schedules WHERE id IN (${replaceIds.map(() => '?').join(',')})`).run(...replaceIds);
            for (const change of reflowChanges) {
                for (const id of change.ids) {
                    await tx.prepare(`UPDATE schedules SET date = ?, start_time = ?, end_time = ? WHERE id = ?`)
                        .run(change.date, change.start_time, change.end_time, id);
                }
            }

            const rows = sessions.map((s) => ({
                task_id: s.task_id,
                date: dateByDayIndex.get(s.day_index) || null,
                start_time: minutesToTime(s.start_minutes),
                end_time: minutesToTime(s.end_minutes),
                start_page: s.start_page >= 0 ? s.start_page : null,
                end_page: s.end_page >= 0 ? s.end_page : null,
                part: s.part,
                total_parts: s.total_parts
            }));

            // Every new session in one database round trip, not one each.
            const results = await tx.batch(rows.map((r) => ({
                sql: `INSERT INTO schedules (task_id, date, start_time, end_time, start_page, end_page)
                      VALUES (?, ?, ?, ?, ?, ?)`,
                args: [r.task_id, r.date, r.start_time, r.end_time, r.start_page, r.end_page]
            })));

            return rows.map((r, i) => ({ id: results[i].lastInsertRowid, ...r }));
        });

        const schedule = await replace();

        res.json({
            success: true,
            message: 'Schedule generated by the C++ scheduling engine',
            schedule: [...adjustedKeep, ...schedule],
            preferences,
            warnings,
            unscheduled_minutes: unscheduledMinutes,
            deadline_shortfall_minutes: deadlineShortfallMinutes + heldDeadlineRiskMinutes
        });
    } catch (error) {
        if (error.message && /fixed session|remaining sessions/i.test(error.message)) {
            return res.status(409).json({ success: false, error: error.message });
        }
        console.error('Generate schedule error:', error);
        res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' });
    }
});

// ==========================================
// GET /api/schedule
// Read back this user's current stored schedule, with enough joined
// task/section/course info for the dashboard/schedule pages to render
// without a second round trip.
// ==========================================
router.get('/', async (req, res) => {
    try {
        const rows = await db.prepare(`
            SELECT
                sch.id,
                sch.task_id,
                sch.date,
                sch.start_time,
                sch.end_time,
                sch.completed,
                sch.fixed,
                sch.start_page,
                sch.end_page,
                s.title,
                s.minutes_customized,
                s.material_id,
                m.filename AS material_name,
                c.id AS course_id,
                c.name AS course_name,
                c.icon AS course_icon,
                c.color AS course_color,
                t.status AS task_status,
                t.priority,
                COALESCE(t.deadline, m.deadline) AS deadline
            FROM schedules sch
            JOIN tasks t ON t.id = sch.task_id
            JOIN sections s ON s.id = t.section_id
            JOIN courses c ON c.id = s.course_id
            LEFT JOIN materials m ON m.id = s.material_id
            WHERE c.user_id = ?
            ORDER BY sch.date ASC, sch.start_time ASC, sch.id ASC
        `).all(req.user.id);

        res.json({ success: true, schedule: rows });
    } catch (error) {
        console.error('Get schedule error:', error);
        res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' });
    }
});

// Preview or atomically apply a manual move and reflow flexible future blocks.
router.post('/move', async (req, res) => {
    try {
        const ids = Array.isArray(req.body.ids) ? [...new Set(req.body.ids.map(Number))] : [];
        if (!ids.length || ids.some(id => !Number.isInteger(id) || id <= 0)) return res.status(400).json({ success: false, error: 'Choose a session to move.' });
        const move = { date: String(req.body.date || ''), start_time: String(req.body.start_time || ''), end_time: String(req.body.end_time || '') };
        if (!/^([0-3]\d|4[0-7]):[0-5]\d$/.test(move.start_time) || !/^([0-3]\d|4[0-7]):[0-5]\d$/.test(move.end_time)) {
            return res.status(400).json({ success: false, error: 'Enter valid start and end times.' });
        }
        const rows = await db.prepare(`SELECT sch.id, sch.task_id, sch.date, sch.start_time, sch.end_time, sch.completed, sch.fixed
            FROM schedules sch JOIN tasks t ON t.id = sch.task_id JOIN sections s ON s.id = t.section_id
            JOIN courses c ON c.id = s.course_id WHERE c.user_id = ?`).all(req.user.id);
        const preferences = await getPreferences(req.user.id);
        const changes = planMove(rows, ids, move, preferences, readClock(req.body));
        if (req.body.preview === true) return res.json({ success: true, changes });
        const apply = db.transaction(async tx => {
            for (const change of changes) {
                for (const id of change.ids) {
                    const original = rows.find(r => r.id === id);
                    const result = await tx.prepare(`UPDATE schedules SET date = ?, start_time = ?, end_time = ?, fixed = ?
                        WHERE id = ? AND date = ? AND start_time = ? AND end_time = ?`).run(
                        change.date, change.start_time, change.end_time, change.fixed ? 1 : 0,
                        id, original.date, original.start_time, original.end_time);
                    if (!result.changes) throw new Error('The schedule changed while you were editing. Reload and try again.');
                }
            }
        });
        await apply();
        res.json({ success: true, changes });
    } catch (error) {
        if (error.message && !/SQL|database|constraint/i.test(error.message)) return res.status(409).json({ success: false, error: error.message });
        console.error('Move schedule error:', error);
        res.status(500).json({ success: false, error: 'Could not move this session.' });
    }
});

// ==========================================
// POST /api/schedule/swap   { first: [ids], second: [ids] }
// Switch the order of two sessions on the same day. Each is the schedule
// rows sharing one time block (a session covering several sections). The
// later one moves to the earlier one's start and the earlier one follows
// after the same gap, so the day keeps its span even if the lengths differ.
// ==========================================
router.post('/swap', async (req, res) => {
    try {
        const idsOf = (list) => (Array.isArray(list) ? list.map(Number).filter((n) => Number.isInteger(n) && n > 0) : []);
        const firstIds = idsOf(req.body && req.body.first);
        const secondIds = idsOf(req.body && req.body.second);
        if (firstIds.length === 0 || secondIds.length === 0) {
            return res.status(400).json({ success: false, error: 'Two sessions are needed to switch.' });
        }

        const allIds = [...firstIds, ...secondIds];
        const rows = await db.prepare(`
            SELECT sch.id, sch.date, sch.start_time, sch.end_time, c.user_id AS owner_user_id
            FROM schedules sch
            JOIN tasks t ON t.id = sch.task_id
            JOIN sections s ON s.id = t.section_id
            JOIN courses c ON c.id = s.course_id
            WHERE sch.id IN (${allIds.map(() => '?').join(',')})
        `).all(...allIds);

        const byId = new Map(rows.map((r) => [r.id, r]));
        if (allIds.some((id) => !byId.has(id) || byId.get(id).owner_user_id !== req.user.id)) {
            return res.status(404).json({ success: false, error: 'Session not found' });
        }

        // Every row of a session must share its date and time block.
        const blockOf = (ids) => {
            const first = byId.get(ids[0]);
            const same = ids.every((id) => {
                const r = byId.get(id);
                return r.date === first.date && r.start_time === first.start_time && r.end_time === first.end_time;
            });
            return same ? { ids, date: first.date, start: timeToMinutes(first.start_time), end: timeToMinutes(first.end_time) } : null;
        };
        let earlier = blockOf(firstIds);
        let later = blockOf(secondIds);
        if (!earlier || !later) {
            return res.status(400).json({ success: false, error: 'Each session must be one time block.' });
        }
        if (earlier.date !== later.date) {
            return res.status(400).json({ success: false, error: 'Only sessions on the same day can be switched.' });
        }
        if (later.start < earlier.start) [earlier, later] = [later, earlier];
        if (later.start < earlier.end) {
            return res.status(400).json({ success: false, error: 'These sessions overlap.' });
        }

        const gap = later.start - earlier.end;
        const movedUp = { start: earlier.start, end: earlier.start + (later.end - later.start) };
        const movedDown = { start: movedUp.end + gap, end: later.end };

        const update = (ids, times) => ids.map((id) => ({
            sql: `UPDATE schedules SET start_time = ?, end_time = ?, fixed = 1 WHERE id = ?`,
            args: [minutesToTime(times.start), minutesToTime(times.end), id]
        }));
        await db.batch([...update(later.ids, movedUp), ...update(earlier.ids, movedDown)]);

        res.json({
            success: true,
            moved_earlier: { ids: later.ids, start_time: minutesToTime(movedUp.start), end_time: minutesToTime(movedUp.end) },
            moved_later: { ids: earlier.ids, start_time: minutesToTime(movedDown.start), end_time: minutesToTime(movedDown.end) }
        });
    } catch (error) {
        console.error('Swap sessions error:', error);
        res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' });
    }
});

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
// Up to 47:59 - times after midnight of a study night count on from 24:00.
const TIME_PATTERN = /^([0-3]\d|4[0-7]):[0-5]\d$/;

// ==========================================
// PUT /api/schedule/:id
// Manually move or resize one scheduled session - for when the
// C++-generated time just doesn't work and the user would rather adjust
// it directly than regenerate the whole week. date/start_time/end_time
// are all optional; whichever are omitted keep their current value.
// ==========================================
router.put('/:id', async (req, res) => {
    try {
        const scheduleId = Number(req.params.id);
        if (!scheduleId) {
            return res.status(400).json({ success: false, error: 'Invalid schedule ID' });
        }

        const existing = await db.prepare(`
            SELECT sch.id, sch.date, sch.start_time, sch.end_time, c.user_id AS owner_user_id
            FROM schedules sch
            JOIN tasks t ON t.id = sch.task_id
            JOIN sections s ON s.id = t.section_id
            JOIN courses c ON c.id = s.course_id
            WHERE sch.id = ?
        `).get(scheduleId);

        // Same 404 whether the schedule entry doesn't exist or just isn't
        // this user's - don't reveal that an ID belongs to someone else.
        if (!existing || existing.owner_user_id !== req.user.id) {
            return res.status(404).json({ success: false, error: `Schedule entry ${scheduleId} does not exist` });
        }

        const body = req.body || {};
        const date = body.date !== undefined ? String(body.date) : existing.date;
        const startTime = body.start_time !== undefined ? String(body.start_time) : existing.start_time;
        const endTime = body.end_time !== undefined ? String(body.end_time) : existing.end_time;

        if (!DATE_PATTERN.test(date)) {
            return res.status(400).json({ success: false, error: 'date must be in YYYY-MM-DD format.' });
        }
        if (!TIME_PATTERN.test(startTime) || !TIME_PATTERN.test(endTime)) {
            return res.status(400).json({ success: false, error: 'start_time/end_time must be in 24-hour HH:MM format.' });
        }
        if (startTime >= endTime) {
            return res.status(400).json({ success: false, error: 'end_time must be after start_time.' });
        }

        const rows = await db.prepare(`SELECT sch.id, sch.date, sch.start_time, sch.end_time, sch.completed, sch.fixed
            FROM schedules sch JOIN tasks t ON t.id = sch.task_id JOIN sections s ON s.id = t.section_id
            JOIN courses c ON c.id = s.course_id WHERE c.user_id = ?`).all(req.user.id);
        const changes = planMove(rows, [scheduleId], { date, start_time: startTime, end_time: endTime },
            await getPreferences(req.user.id), readClock(body));
        const apply = db.transaction(async tx => {
            for (const change of changes) {
                for (const id of change.ids) {
                    const original = rows.find(r => r.id === id);
                    const result = await tx.prepare(`UPDATE schedules SET date = ?, start_time = ?, end_time = ?, fixed = ?
                        WHERE id = ? AND date = ? AND start_time = ? AND end_time = ?`).run(
                        change.date, change.start_time, change.end_time, change.fixed ? 1 : 0,
                        id, original.date, original.start_time, original.end_time);
                    if (!result.changes) throw new Error('The schedule changed while you were editing. Reload and try again.');
                }
            }
        });
        await apply();

        res.json({
            success: true,
            message: 'Session time updated successfully',
            schedule: { id: scheduleId, date, start_time: startTime, end_time: endTime },
            changes
        });
    } catch (error) {
        if (error.message && !/SQL|database|constraint/i.test(error.message)) return res.status(409).json({ success: false, error: error.message });
        console.error('Update schedule entry error:', error);
        res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' });
    }
});

module.exports = router;
