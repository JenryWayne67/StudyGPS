const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createClient } = require('@libsql/client');
const { ensureProgressHistory } = require('../backend/lib/progressHistory');
const { weeklyProgress, weekStart, localDay } = require('../backend/lib/progressWeekly');

test('weeks and logged study use the student time zone', () => {
  assert.equal(localDay('2026-11-29T18:30:00Z', 'Asia/Yangon'), '2026-11-30');
  assert.equal(weekStart('2026-12-06'), '2026-11-30');
  assert.equal(weekStart('2026-12-07'), '2026-12-07');
  assert.equal(weekStart('2026-02-30'), null);
});

test('weekly report keeps completed study and past plans after task regeneration', async () => {
  const client = createClient({ url: 'file::memory:' });
  try {
    await client.executeMultiple(fs.readFileSync(path.join(__dirname, '../database/schema.sql'), 'utf8'));
    await ensureProgressHistory(client);
    const run = (sql, args = []) => client.execute({ sql, args });
    await run(`INSERT INTO users (id, name, email) VALUES (1, 'Student', 'student@example.com')`);
    await run(`INSERT INTO user_preferences (user_id, timezone) VALUES (1, 'UTC')`);
    await run(`INSERT INTO courses (id, user_id, name) VALUES (1, 1, 'Biology')`);
    await run(`INSERT INTO sections (id, course_id, title, estimated_minutes) VALUES (1, 1, 'Cells', 60)`);
    await run(`INSERT INTO tasks (id, section_id, status, completed_at) VALUES (1, 1, 'Completed', '2026-11-30T11:00:00Z')`);
    await run(`INSERT INTO schedules (id, task_id, date, start_time, end_time, completed, completed_at) VALUES (1, 1, '2026-11-30', '09:00', '10:00', 1, '2026-11-30T10:00:00Z')`);
    await run(`INSERT INTO study_sessions (id, task_id, actual_minutes, end_time) VALUES (1, 1, 45, '2026-11-30T10:00:00Z')`);
    const db = { prepare: (sql) => ({ get: async (...args) => (await run(sql, args)).rows[0], all: async (...args) => (await run(sql, args)).rows }) };
    const now = new Date('2026-12-02T12:00:00Z');
    let report = await weeklyProgress(db, 1, '2026-11-30', now);
    assert.equal(report.studied_minutes, 45);
    assert.equal(report.planned_minutes, 60);
    assert.equal(report.completed_sessions, 1);
    assert.equal(report.tasks_finished, 1);
    await run(`DELETE FROM schedules WHERE task_id = 1`);
    await run(`DELETE FROM study_sessions WHERE task_id = 1`);
    await run(`DELETE FROM tasks WHERE id = 1`);
    report = await weeklyProgress(db, 1, '2026-11-30', now);
    assert.equal(report.studied_minutes, 45);
    assert.equal(report.planned_minutes, 60);
    assert.equal(report.tasks_finished, 1);
    await run(`INSERT INTO progress_schedule_history (source_id, user_id, course_name, task_name, date, start_time, end_time, completed, archived_at)
      VALUES (2, 1, 'Biology', 'Replaced future plan', '2026-12-04', '09:00', '10:00', 0, '2026-11-30T12:00:00Z')`);
    report = await weeklyProgress(db, 1, '2026-11-30', now);
    assert.equal(report.planned_minutes, 60, 'a replaced future plan is not counted');
    assert.equal(weekStart('2026-12-06'), '2026-11-30');
  } finally {
    client.close();
  }
});

test('an early completed block counts immediately and PDF deadlines appear as due soon', async () => {
  const client = createClient({ url: 'file::memory:' });
  try {
    await client.executeMultiple(fs.readFileSync(path.join(__dirname, '../database/schema.sql'), 'utf8'));
    await ensureProgressHistory(client);
    const run = (sql, args = []) => client.execute({ sql, args });
    await run(`INSERT INTO users (id, name, email) VALUES (1, 'Student', 'student@example.com')`);
    await run(`INSERT INTO user_preferences (user_id, timezone) VALUES (1, 'UTC')`);
    await run(`INSERT INTO courses (id, user_id, name) VALUES (1, 1, 'Biology')`);
    await run(`INSERT INTO materials (id, course_id, filename, deadline) VALUES (1, 1, 'cells.pdf', '2026-12-04')`);
    await run(`INSERT INTO sections (id, course_id, material_id, title) VALUES (1, 1, 1, 'Cells')`);
    await run(`INSERT INTO tasks (id, section_id, status) VALUES (1, 1, 'In Progress')`);
    await run(`INSERT INTO schedules (id, task_id, date, start_time, end_time, completed, completed_at)
      VALUES (1, 1, '2026-12-01', '18:00', '19:00', 1, '2026-12-01T12:00:00Z')`);
    await run(`INSERT INTO schedules (id, task_id, date, start_time, end_time, completed)
      VALUES (2, 1, '2026-12-01', '20:00', '21:00', 0)`);
    const db = { prepare: (sql) => ({ get: async (...args) => (await run(sql, args)).rows[0], all: async (...args) => (await run(sql, args)).rows }) };
    const report = await weeklyProgress(db, 1, '2026-11-30', new Date('2026-12-01T12:01:00Z'));
    assert.equal(report.completed_sessions, 1);
    assert.equal(report.due_sessions, 1);
    assert.equal(report.due_soon, 1);
    assert.equal(report.sessions.find(s => s.start_time === '18:00').due, true);
    assert.equal(report.sessions.find(s => s.start_time === '20:00').due, false);
  } finally {
    client.close();
  }
});
