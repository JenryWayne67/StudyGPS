const test = require('node:test');
const assert = require('node:assert/strict');
const { validateDaySchedule } = require('../backend/routes/preferences');

test('daily availability accepts separate windows and rejects overlaps', () => {
  assert.equal(validateDaySchedule({ Monday: { windows: [
    { start: '09:00', end: '11:00' }, { start: '14:00', end: '17:00' }
  ], target_minutes: 120 } }), true);
  assert.equal(validateDaySchedule({ Monday: { windows: [
    { start: '09:00', end: '11:00' }, { start: '10:00', end: '12:00' }
  ], target_minutes: 120 } }), false);
  assert.equal(validateDaySchedule({ Monday: { windows: [{ start: '09:00', end: '11:00' }], target_minutes: -1 } }), false);
});
