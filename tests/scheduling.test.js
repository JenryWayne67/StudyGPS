// Free-time slots built from study-hour preferences (backend/lib/scheduling.js).
// 2026-11-30 is a Monday; every test fixes "today" so results never depend
// on when or where the tests run.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
    splitAroundLongBreak,
    buildSlotsAndDateMap,
    daysUntil,
    readClock,
    timeToMinutes,
    minutesToTime,
    remainingTask
} = require('../backend/lib/scheduling');

const MONDAY = new Date(2026, 10, 30);
const at = (hhmm) => timeToMinutes(hhmm);

function prefs(overrides = {}) {
    return {
        study_days: 'Monday,Tuesday,Wednesday,Thursday,Friday',
        preferred_start: '18:30',
        preferred_end: '22:00',
        day_schedule: {},
        session_length: 50,
        break_length: 10,
        max_daily_minutes: 120,
        ...overrides
    };
}

test('times convert both ways, including past midnight', () => {
    assert.equal(timeToMinutes('18:30'), 1110);
    assert.equal(timeToMinutes('nonsense'), 0);
    assert.equal(minutesToTime(1110), '18:30');
    assert.equal(minutesToTime(1510), '25:10'); // 1:10 AM of the same study night
});

test('a weekend window spanning dinner is split around 6:00-7:30 PM', () => {
    assert.deepEqual(splitAroundLongBreak(at('14:30'), at('22:00'), 'Saturday'), [
        { startMinutes: at('14:30'), endMinutes: at('18:00') },
        { startMinutes: at('19:30'), endMinutes: at('22:00') }
    ]);
});

test('a weekend window spanning lunch is split around 12:00-1:30 PM', () => {
    assert.deepEqual(splitAroundLongBreak(at('09:00'), at('17:00'), 'Sunday'), [
        { startMinutes: at('09:00'), endMinutes: at('12:00') },
        { startMinutes: at('13:30'), endMinutes: at('17:00') }
    ]);
});

test('a weekend window spanning lunch and dinner is split around both', () => {
    assert.deepEqual(splitAroundLongBreak(at('09:00'), at('22:00'), 'Saturday'), [
        { startMinutes: at('09:00'), endMinutes: at('12:00') },
        { startMinutes: at('13:30'), endMinutes: at('18:00') },
        { startMinutes: at('19:30'), endMinutes: at('22:00') }
    ]);
});

test('a weekday window spanning lunch and dinner is left whole', () => {
    assert.deepEqual(splitAroundLongBreak(at('09:00'), at('22:00'), 'Tuesday'), [
        { startMinutes: at('09:00'), endMinutes: at('22:00') }
    ]);
});

test('a window starting after dinner is left whole', () => {
    assert.deepEqual(splitAroundLongBreak(at('18:30'), at('22:00'), 'Saturday'), [
        { startMinutes: at('18:30'), endMinutes: at('22:00') }
    ]);
});

test('a 3-hour evening window starting at dinner is left whole', () => {
    assert.deepEqual(splitAroundLongBreak(at('18:00'), at('21:00'), 'Sunday'), [
        { startMinutes: at('18:00'), endMinutes: at('21:00') }
    ]);
});

test('a dinner split leaving only slivers keeps the original window', () => {
    assert.deepEqual(splitAroundLongBreak(at('17:50'), at('19:40'), 'Saturday'), [
        { startMinutes: at('17:50'), endMinutes: at('19:40') }
    ]);
});

test('slots only fall on study days, for 90 days from today', () => {
    const { slots, dateByDayIndex } = buildSlotsAndDateMap(prefs(), { today: MONDAY, nowMinutes: 0 });
    const labels = new Set(slots.map((s) => s.dayLabel));
    assert.deepEqual([...labels].sort(), ['Friday', 'Monday', 'Thursday', 'Tuesday', 'Wednesday']);
    assert.equal(slots.filter((s) => s.dayIndex >= 0).length, 65); // weekdays in 90 days
    assert.ok(slots.every((s) => s.dayIndex >= -1 && s.dayIndex < 90));
    assert.equal(dateByDayIndex.get(0), '2026-11-30');
    assert.equal(dateByDayIndex.get(-1), '2026-11-29');
    assert.equal(dateByDayIndex.get(13), '2026-12-13');
});

test("today's slot starts no earlier than now, rounded up to 5 minutes", () => {
    const { slots } = buildSlotsAndDateMap(prefs(), { today: MONDAY, nowMinutes: at('19:02') });
    const today = slots.find((s) => s.dayIndex === 0);
    assert.equal(today.startMinutes, at('19:05'));
    assert.equal(today.endMinutes, at('22:00'));
});

test('a window already over today leaves no slot today', () => {
    const { slots } = buildSlotsAndDateMap(prefs(), { today: MONDAY, nowMinutes: at('22:30') });
    assert.equal(slots.some((s) => s.dayIndex === 0), false);
});

test('weekday slots stay packed even when the window covers lunch and dinner', () => {
    const { slots } = buildSlotsAndDateMap(
        prefs({
            study_days: 'Tuesday',
            day_schedule: { Tuesday: { start: '09:00', end: '22:00' } }
        }),
        { today: MONDAY, nowMinutes: 0 }
    );
    const tuesday = slots.filter((s) => s.dayIndex === 1);
    assert.deepEqual(tuesday.map((s) => [s.startMinutes, s.endMinutes]), [[at('09:00'), at('22:00')]]);
});

test('weekend slots leave lunch and dinner when the window spans both', () => {
    const { slots } = buildSlotsAndDateMap(
        prefs({
            study_days: 'Saturday',
            day_schedule: { Saturday: { start: '09:00', end: '22:00' } }
        }),
        { today: MONDAY, nowMinutes: 0 }
    );
    const saturday = slots.filter((s) => s.dayLabel === 'Saturday' && s.dayIndex === 5);
    assert.deepEqual(saturday.map((s) => [s.startMinutes, s.endMinutes]), [
        [at('09:00'), at('12:00')],
        [at('13:30'), at('18:00')],
        [at('19:30'), at('22:00')]
    ]);
});

test('per-day hours override the default window', () => {
    const { slots } = buildSlotsAndDateMap(
        prefs({ study_days: 'Saturday', day_schedule: { Saturday: { start: '09:00', end: '12:00' } } }),
        { today: MONDAY, nowMinutes: 0 }
    );
    assert.ok(slots.length > 0);
    for (const s of slots) {
        assert.equal(s.dayLabel, 'Saturday');
        assert.equal(s.startMinutes, at('09:00'));
        assert.equal(s.endMinutes, at('12:00'));
    }
});

test('multiple availability windows keep one daily study target', () => {
    const { slots } = buildSlotsAndDateMap(
        prefs({ study_days: 'Monday', day_schedule: { Monday: {
            windows: [{ start: '09:00', end: '11:00' }, { start: '14:00', end: '17:00' }], target_minutes: 90
        } } }),
        { today: MONDAY, nowMinutes: 0 }
    );
    const monday = slots.filter(s => s.dayIndex === 0);
    assert.deepEqual(monday.map(s => [s.startMinutes, s.endMinutes]), [[at('09:00'), at('11:00')], [at('14:00'), at('17:00')]]);
    assert.ok(monday.every(s => s.dailyTarget === 90));
});

test('an overnight window stays on its own day, counting on past 24:00', () => {
    const { slots } = buildSlotsAndDateMap(
        prefs({ study_days: 'Monday', preferred_start: '20:30', preferred_end: '02:00' }),
        { today: MONDAY, nowMinutes: 0 }
    );
    const monday = slots.find((s) => s.dayIndex === 0);
    assert.equal(monday.startMinutes, at('20:30'));
    assert.equal(monday.endMinutes, 24 * 60 + at('02:00'));
});

test("an overnight window stops where the next day's own hours begin", () => {
    const { slots } = buildSlotsAndDateMap(
        prefs({
            study_days: 'Monday,Tuesday',
            day_schedule: {
                Monday: { start: '22:00', end: '03:00' },
                Tuesday: { start: '01:00', end: '04:00' }
            }
        }),
        { today: MONDAY, nowMinutes: 0 }
    );
    const monday = slots.find((s) => s.dayIndex === 0);
    assert.equal(monday.endMinutes, 24 * 60 + at('01:00'));
});

test("after midnight, the rest of last night's window is still offered", () => {
    // Sunday 20:30-02:00, and it's now 00:30 on Monday.
    const { slots } = buildSlotsAndDateMap(
        prefs({ study_days: 'Sunday', preferred_start: '20:30', preferred_end: '02:00' }),
        { today: MONDAY, nowMinutes: at('00:30') }
    );
    const lastNight = slots.find((s) => s.dayIndex === -1);
    assert.equal(lastNight.dayLabel, 'Sunday');
    assert.equal(lastNight.startMinutes, 24 * 60 + at('00:30'));
    assert.equal(lastNight.endMinutes, 24 * 60 + at('02:00'));
});

test('days until a deadline count calendar days from today', () => {
    assert.equal(daysUntil(null, MONDAY), 10000); // no deadline sorts after dated work
    assert.equal(daysUntil('2026-12-03', MONDAY), 3);
    assert.equal(daysUntil('2026-12-03T23:59:00Z', MONDAY), 3);
    assert.equal(daysUntil('2026-11-28', MONDAY), -2); // overdue
    assert.equal(daysUntil('not a date', MONDAY), 10000);
});

test('remaining work drops held minutes and continues a PDF after the last held page', () => {
    const task = { id: 4, estimated_minutes: 150, start_page: 1, end_page: 30 };
    const held = [{ task_id: 4, start_time: '18:30', end_time: '19:20', start_page: 1, end_page: 10 }];
    assert.deepEqual(remainingTask(task, held), { id: 4, estimated_minutes: 100, start_page: 11, end_page: 30 });
    assert.equal(remainingTask({ id: 5, estimated_minutes: 50 }, [
        { task_id: 5, start_time: '18:30', end_time: '19:20' }
    ]), null);
});

test("the browser's date and time are used when valid", () => {
    const clock = readClock({ today: '2026-11-30', now_minutes: 600 });
    assert.equal(clock.nowMinutes, 600);
    assert.equal(clock.today.getFullYear(), 2026);
    assert.equal(clock.today.getMonth(), 10);
    assert.equal(clock.today.getDate(), 30);
});

test("an invalid browser clock falls back to the server's", () => {
    for (const body of [{ today: '2026-11-30', now_minutes: 1440 }, { today: '30/11/2026', now_minutes: 5 }, {}]) {
        const clock = readClock(body);
        const now = new Date();
        assert.equal(clock.today.getDate(), now.getDate());
        assert.ok(clock.nowMinutes >= 0 && clock.nowMinutes < 1440);
    }
});
