const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studygps-hours-'));
process.env.TURSO_DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
process.env.TURSO_AUTH_TOKEN = 'unused-for-a-local-file';

const { db, client } = require('../backend/lib/db');
const engine = require('../backend/lib/runEngine');
engine.runEngine = async (name, input) => {
  assert.equal(name, 'scheduler');
  const config = input.split('\n').find(line => line.startsWith('CONFIG|'))?.split('|');
  const task = input.split('\n').find(line => line.startsWith('TASK|'))?.split('|');
  const slot = input.split('\n').find(line => line.startsWith('SLOT|'))?.split('|');
  if (!task || !slot) return '';
  const start = Number(slot[3]);
  const session = Number(config?.[1]) || 50;
  return `task_id=${task[1]} day_index=${slot[2]} day_label=${slot[1]} start_minutes=${start} end_minutes=${start + session} start_page=-1 end_page=-1 part=1 total_parts=1\n`;
};
const scheduleRoutes = require('../backend/routes/schedule');

const settings = {
  study_days: ['Monday', 'Tuesday'], preferred_start: '09:00', preferred_end: '12:00',
  day_schedule: {
    Monday: { windows: [{ start: '09:00', end: '11:00' }], target_minutes: 60 },
    Tuesday: { windows: [{ start: '09:00', end: '12:00' }], target_minutes: 120 }
  },
  session_length: 50, break_length: 10, max_daily_minutes: 120
};
let server;
let base;

test.before(async () => {
  await client.executeMultiple(fs.readFileSync(path.join(__dirname, '../database/schema.sql'), 'utf8'));
  await db.prepare(`INSERT INTO users (id, name, email) VALUES (1, 'Student', 'student@example.com')`).run();
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = { id: 1 }; req.isAuthenticated = () => true; next(); });
  app.use('/api/schedule', scheduleRoutes);
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  client.close();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
});

async function generate(preferences, releaseIds) {
  const response = await fetch(`${base}/api/schedule/generate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ today: '2026-11-30', now_minutes: 0, preferences,
      ...(releaseIds ? { release_ids: releaseIds } : {}) })
  });
  return { status: response.status, body: await response.json() };
}

test('saving hours also regenerates in one request', async () => {
  const result = await generate(settings);
  assert.equal(result.status, 200);
  assert.equal(result.body.success, true);
  const saved = await db.prepare(`SELECT study_days, day_schedule FROM user_preferences WHERE user_id = 1`).get();
  assert.equal(saved.study_days, 'Monday,Tuesday');
  assert.equal(JSON.parse(saved.day_schedule).Monday.target_minutes, 60);
});

test('a fixed-session conflict leaves previously saved hours intact', async () => {
  await db.prepare(`INSERT INTO courses (id, user_id, name) VALUES (1, 1, 'Course')`).run();
  await db.prepare(`INSERT INTO sections (id, course_id, title) VALUES (1, 1, 'Section')`).run();
  await db.prepare(`INSERT INTO tasks (id, section_id, status) VALUES (1, 1, 'Completed')`).run();
  await db.prepare(`INSERT INTO schedules (task_id, date, start_time, end_time, fixed) VALUES (1, '2026-12-01', '09:00', '10:00', 1)`).run();
  const result = await generate({ ...settings, study_days: ['Monday'] });
  assert.equal(result.status, 409);
  assert.match(result.body.error, /fixed session/i);
  const saved = await db.prepare(`SELECT study_days FROM user_preferences WHERE user_id = 1`).get();
  assert.equal(saved.study_days, 'Monday,Tuesday');
});

test('changing available times moves a flexible future session', async () => {
  await db.prepare(`INSERT INTO sections (id, course_id, title, estimated_minutes) VALUES (2, 1, 'Next section', 50)`).run();
  await db.prepare(`INSERT INTO tasks (id, section_id, status) VALUES (2, 2, 'Not Started')`).run();
  await db.prepare(`INSERT INTO schedules (task_id, date, start_time, end_time) VALUES (2, '2026-11-30', '09:00', '09:50')`).run();
  const changed = { ...settings, day_schedule: { ...settings.day_schedule,
    Monday: { windows: [{ start: '10:00', end: '12:00' }], target_minutes: 60 } } };
  const result = await generate(changed);
  assert.equal(result.status, 200);
  const rows = await db.prepare(`SELECT date, start_time, end_time FROM schedules WHERE task_id = 2`).all();
  assert.deepEqual(rows.map(row => [row.date, row.start_time, row.end_time]), [['2026-11-30', '10:00', '10:50']]);
  const saved = await db.prepare(`SELECT day_schedule FROM user_preferences WHERE user_id = 1`).get();
  assert.equal(JSON.parse(saved.day_schedule).Monday.windows[0].start, '10:00');
});

test('changing session length rebuilds future unfixed blocks to the new duration', async () => {
  const result = await generate({ ...settings, session_length: 60 });
  assert.equal(result.status, 200);
  const rows = await db.prepare(`SELECT start_time, end_time FROM schedules WHERE task_id = 2`).all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].end_time, '10:00');
});

test('a future pinned block can be released and replanned', async () => {
  const old = await db.prepare(`SELECT id FROM schedules WHERE task_id = 2`).get();
  await db.prepare(`UPDATE schedules SET start_time = '09:00', end_time = '09:50', fixed = 1 WHERE id = ?`).run(old.id);
  const result = await generate({ ...settings, day_schedule: { ...settings.day_schedule,
    Monday: { windows: [{ start: '10:00', end: '12:00' }], target_minutes: 60 } } }, [old.id]);
  assert.equal(result.status, 200);
  const rows = await db.prepare(`SELECT start_time, end_time, fixed FROM schedules WHERE task_id = 2`).all();
  assert.deepEqual(rows.map(row => [row.start_time, row.end_time, row.fixed]), [['10:00', '10:50', 0]]);
});

test('a pinned block on its due date is reported as a deadline risk', async () => {
  await db.prepare(`UPDATE tasks SET deadline = '2026-12-01' WHERE id = 2`).run();
  await db.prepare(`UPDATE schedules SET date = '2026-12-01', start_time = '10:10', end_time = '11:00', fixed = 1 WHERE task_id = 2`).run();
  const result = await generate(settings);
  assert.equal(result.status, 200);
  assert.equal(result.body.deadline_shortfall_minutes, 50);
  assert.match(result.body.warnings.join(' '), /on or after its deadline/i);
});
