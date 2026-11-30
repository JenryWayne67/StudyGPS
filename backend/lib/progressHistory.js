// Keep report facts when regenerated materials or schedules remove live rows.
// Triggers run inside the caller's transaction, so failed deletes leave no snapshots.
async function ensureProgressHistory(client) {
  const statements = [
    `CREATE TABLE IF NOT EXISTS progress_study_history (source_id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, course_name TEXT NOT NULL, task_name TEXT NOT NULL, actual_minutes INTEGER NOT NULL, end_time TEXT)`,
    `CREATE TABLE IF NOT EXISTS progress_schedule_history (source_id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, course_name TEXT NOT NULL, task_name TEXT NOT NULL, date TEXT NOT NULL, start_time TEXT NOT NULL, end_time TEXT NOT NULL, completed INTEGER NOT NULL, completed_at TEXT, archived_at TEXT NOT NULL)`,
    `CREATE TABLE IF NOT EXISTS progress_task_history (source_id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, course_name TEXT NOT NULL, task_name TEXT NOT NULL, completed_at TEXT)`,
    `CREATE TRIGGER IF NOT EXISTS archive_progress_study BEFORE DELETE ON study_sessions BEGIN
       INSERT OR IGNORE INTO progress_study_history
       SELECT OLD.id, c.user_id, c.name, s.title, COALESCE(OLD.actual_minutes, 0), OLD.end_time
       FROM tasks t JOIN sections s ON s.id = t.section_id JOIN courses c ON c.id = s.course_id WHERE t.id = OLD.task_id;
     END`,
    `CREATE TRIGGER IF NOT EXISTS archive_progress_schedule BEFORE DELETE ON schedules BEGIN
       INSERT OR IGNORE INTO progress_schedule_history
       SELECT OLD.id, c.user_id, c.name, s.title, OLD.date, OLD.start_time, OLD.end_time,
              COALESCE(OLD.completed, 0), OLD.completed_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       FROM tasks t JOIN sections s ON s.id = t.section_id JOIN courses c ON c.id = s.course_id WHERE t.id = OLD.task_id;
     END`,
    `CREATE TRIGGER IF NOT EXISTS archive_progress_task BEFORE DELETE ON tasks BEGIN
       INSERT OR IGNORE INTO progress_task_history
       SELECT OLD.id, c.user_id, c.name, s.title, OLD.completed_at
       FROM sections s JOIN courses c ON c.id = s.course_id WHERE s.id = OLD.section_id;
     END`
  ];
  for (const sql of statements) await client.execute(sql);
}

module.exports = { ensureProgressHistory };
