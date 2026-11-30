const test = require('node:test');
const assert = require('node:assert/strict');
const { planMove, planReflow } = require('../backend/lib/reflowSchedule');

const clock = { today: new Date(2026, 10, 30), nowMinutes: 0 };
const prefs = {
  study_days: 'Monday,Tuesday', preferred_start: '09:00', preferred_end: '12:00',
  day_schedule: { Monday: { windows: [{ start: '09:00', end: '11:00' }], target_minutes: 60 },
    Tuesday: { windows: [{ start: '09:00', end: '12:00' }], target_minutes: 120 } },
  max_daily_minutes: 120, break_length: 10
};
const rows = [
  { id: 1, date: '2026-11-30', start_time: '09:00', end_time: '10:00', completed: 0, fixed: 0 },
  { id: 2, date: '2026-11-30', start_time: '10:00', end_time: '11:00', completed: 0, fixed: 0 }
];

test('manual move fixes the selected block and reflows the other block', () => {
  const changes = planMove(rows, [1], { date: '2026-12-01', start_time: '09:00', end_time: '10:00' }, prefs, clock);
  assert.deepEqual(changes.find(c => c.fixed).ids, [1]);
  assert.equal(changes.find(c => c.fixed).date, '2026-12-01');
  assert.equal(changes.find(c => !c.fixed).start_time, '09:00');
  assert.equal(changes.find(c => !c.fixed).date, '2026-11-30');
});

test('a moved session must fit available time and daily target', () => {
  assert.throws(() => planMove(rows, [1], { date: '2026-11-30', start_time: '12:00', end_time: '13:00' }, prefs, clock), /available/);
  assert.throws(() => planMove(rows, [1], { date: '2026-11-30', start_time: '09:00', end_time: '11:00' }, prefs, clock), /daily study target/);
});

test('regeneration keeps fixed work and reflows flexible work within the daily target', () => {
  const anchored = [{ ...rows[0], fixed: 1 }, rows[1]];
  const changes = planReflow(anchored, prefs, clock);
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0].ids, [2]);
  assert.equal(changes[0].date, '2026-12-01');
  assert.equal(changes[0].start_time, '09:00');
});

test('regeneration reports a fixed session that no longer fits availability', () => {
  const anchored = [{ ...rows[0], fixed: 1 }];
  const changed = { ...prefs, day_schedule: { ...prefs.day_schedule,
    Monday: { windows: [{ start: '10:00', end: '11:00' }], target_minutes: 60 } } };
  assert.throws(() => planReflow(anchored, changed, clock), /fixed session is outside available time/i);
});
