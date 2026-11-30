// The C++ scheduler (cpp_engine/scheduler.cpp), run the same way the app runs
// it (runScheduler in backend/lib/scheduling.js). Needs the compiled engine:
// `npm run build` first on a fresh checkout.
//
// Besides specific cases, every schedule is checked against rules that must
// always hold (checkScheduleRules below).

const test = require('node:test');
const assert = require('node:assert/strict');
const { runScheduler, buildSlotsAndDateMap } = require('../backend/lib/scheduling');

const MONDAY = new Date(2026, 10, 30);

const PREFS = {
    study_days: 'Monday,Tuesday,Wednesday,Thursday,Friday,Saturday,Sunday',
    preferred_start: '18:30',
    preferred_end: '22:30',
    day_schedule: {},
    session_length: 50,
    break_length: 10,
    max_daily_minutes: 120
};

let nextId = 1;
function task(overrides = {}) {
    return {
        id: nextId++,
        title: 'Task',
        estimated_minutes: 50,
        priority: 10,
        deadline: null,
        difficulty: 1,
        start_page: null,
        end_page: null,
        material_id: null,
        minutes_customized: 0,
        course_id: null,
        ...overrides
    };
}

async function schedule(tasks, prefs = PREFS, nowMinutes = 0) {
    const { slots } = buildSlotsAndDateMap(prefs, { today: MONDAY, nowMinutes });
    const result = await runScheduler({ preferences: prefs, tasks, slots, today: MONDAY });
    checkScheduleRules(result.sessions, slots, prefs);
    return result;
}

// One row per task piece; pieces of one session share day and times.
function distinctSessions(pieces) {
    const byKey = new Map();
    for (const p of pieces) byKey.set(`${p.day_index}|${p.start_minutes}|${p.end_minutes}`, p);
    return [...byKey.values()].sort((a, b) => a.day_index - b.day_index || a.start_minutes - b.start_minutes);
}

function checkScheduleRules(pieces, slots, prefs) {
    const sessions = distinctSessions(pieces);
    const used = new Map();

    for (const s of sessions) {
        const slot = slots.find((sl) => sl.dayIndex === s.day_index &&
            s.start_minutes >= sl.startMinutes && s.end_minutes <= sl.endMinutes);
        assert.ok(slot, `session ${JSON.stringify(s)} is outside every free slot`);
        assert.ok(s.end_minutes - s.start_minutes <= prefs.session_length, 'session longer than the session length');
        used.set(s.day_index, (used.get(s.day_index) || 0) + (s.end_minutes - s.start_minutes));
    }
    for (const [day, minutes] of used) {
        assert.ok(minutes <= prefs.max_daily_minutes, `day ${day} has ${minutes} min, over the daily limit`);
    }
    for (let i = 1; i < sessions.length; i++) {
        const prev = sessions[i - 1];
        const cur = sessions[i];
        if (prev.day_index !== cur.day_index) continue;
        assert.ok(cur.start_minutes >= prev.end_minutes, 'two sessions overlap');
        const sameSlot = slots.some((sl) => sl.dayIndex === cur.day_index &&
            prev.start_minutes >= sl.startMinutes && cur.end_minutes <= sl.endMinutes);
        if (sameSlot) {
            assert.ok(cur.start_minutes - prev.end_minutes >= prefs.break_length, 'no break between sessions');
        }
    }
}

const order = (s) => s.day_index * 10000 + s.start_minutes;

test('an empty task list gives an empty schedule', async () => {
    const { sessions, warnings } = await schedule([]);
    assert.deepEqual(sessions, []);
    assert.deepEqual(warnings, []);
});

test("a PDF's sections are studied in page order and every page is covered", async () => {
    const material = { material_id: 7, course_id: 1 };
    const tasks = [ // deliberately out of order
        task({ ...material, title: 'Part C', start_page: 21, end_page: 30, estimated_minutes: 60 }),
        task({ ...material, title: 'Part A', start_page: 1, end_page: 10, estimated_minutes: 60 }),
        task({ ...material, title: 'Part B', start_page: 11, end_page: 20, estimated_minutes: 60 })
    ];
    const { sessions, warnings } = await schedule(tasks);
    assert.deepEqual(warnings, []);

    const pieces = [...sessions].sort((a, b) => order(a) - order(b) || a.start_page - b.start_page);
    let nextPage = 1;
    for (const p of pieces) {
        assert.ok(p.start_page <= nextPage, `pages ${nextPage}-${p.start_page - 1} were skipped`);
        assert.ok(p.end_page >= p.start_page);
        nextPage = Math.max(nextPage, p.end_page + 1);
    }
    assert.equal(nextPage, 31, 'not every page was scheduled');
});

test('personal tasks use the assigned session length even if the task is 50 minutes', async () => {
    const personal = task({ title: 'Personal task', estimated_minutes: 50, minutes_customized: 1 });
    const { sessions } = await schedule([personal], { ...PREFS, session_length: 60 });
    const blocks = distinctSessions(sessions);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].end_minutes - blocks[0].start_minutes, 60);
});

test('a typed duration still uses full session-length blocks', async () => {
    const t = task({ title: 'Essay', estimated_minutes: 75, minutes_customized: 1 });
    const { sessions } = await schedule([t]);
    const minutes = sessions.map((s) => s.end_minutes - s.start_minutes).sort((a, b) => b - a);
    assert.deepEqual(minutes, [50, 50]);
    assert.deepEqual(sessions.map((s) => `${s.part}/${s.total_parts}`).sort(), ['1/2', '2/2']);
});

test('an evening with a 5-minute break packs full hours until the daily target', async () => {
    const prefs = {
        ...PREFS,
        preferred_start: '18:00',
        preferred_end: '22:00',
        session_length: 60,
        break_length: 5,
        max_daily_minutes: 180,
        study_days: 'Monday'
    };
    const tasks = Array.from({ length: 6 }, (_, i) => task({ title: `Work ${i}`, estimated_minutes: 60 }));
    const { sessions } = await schedule(tasks, prefs);
    const monday = distinctSessions(sessions).filter((s) => s.day_index === 0)
        .sort((a, b) => a.start_minutes - b.start_minutes);
    assert.equal(monday.length, 3);
    assert.deepEqual(monday.map((s) => s.end_minutes - s.start_minutes), [60, 60, 60]);
    assert.equal(monday[1].start_minutes - monday[0].end_minutes, 5);
    assert.equal(monday[2].start_minutes - monday[1].end_minutes, 5);
});

test('the nearer deadline wins even outside the old three-day urgency window', async () => {
    const later = task({ title: 'Big project', priority: 100, deadline: '2026-12-25' });
    const urgent = task({ title: 'Quiz prep', priority: 1, deadline: '2026-12-06' });
    const { sessions } = await schedule([later, urgent]);
    const first = [...sessions].sort((a, b) => order(a) - order(b))[0];
    assert.equal(first.task_id, urgent.id);
});

test('a closer PDF deadline overrides upload order within one course', async () => {
    const later = task({ title: 'Older PDF', material_id: 1, course_id: 1,
        start_page: 1, end_page: 10, deadline: '2026-12-20' });
    const sooner = task({ title: 'Newer PDF', material_id: 2, course_id: 1,
        start_page: 1, end_page: 10, deadline: '2026-12-06' });
    const { sessions } = await schedule([later, sooner]);
    const first = [...sessions].sort((a, b) => order(a) - order(b))[0];
    assert.equal(first.task_id, sooner.id);
});

test('work is never scheduled on or after its date-only deadline', async () => {
    const prefs = { ...PREFS, study_days: 'Monday,Tuesday', preferred_start: '18:00',
        preferred_end: '19:00', session_length: 50, break_length: 10 };
    const dueTomorrow = task({ title: 'Due Tuesday', estimated_minutes: 100, deadline: '2026-12-01' });
    const { sessions, warnings, deadlineShortfallMinutes } = await schedule([dueTomorrow], prefs);
    assert.ok(sessions.every(s => s.day_index < 1));
    assert.equal(sessions.length, 1);
    assert.equal(deadlineShortfallMinutes, 50);
    assert.match(warnings.join(' '), /before its deadline/);
});

test('an overnight session cannot cross into its deadline date', async () => {
    const prefs = { ...PREFS, study_days: 'Monday', preferred_start: '23:30',
        preferred_end: '02:00', session_length: 60 };
    const dueTomorrow = task({ title: 'Due Tuesday', estimated_minutes: 60, deadline: '2026-12-01' });
    const { sessions, deadlineShortfallMinutes } = await schedule([dueTomorrow], prefs);
    assert.equal(sessions.length, 0);
    assert.equal(deadlineShortfallMinutes, 60);
});

test('two courses take turns instead of one finishing first', async () => {
    const a = task({ title: 'Course A notes', material_id: 1, course_id: 1, start_page: 1, end_page: 20, estimated_minutes: 150 });
    const b = task({ title: 'Course B notes', material_id: 2, course_id: 2, start_page: 1, end_page: 20, estimated_minutes: 150 });
    const { sessions } = await schedule([a, b]);
    const sequence = distinctSessions(sessions).map((s) => s.task_id);
    assert.equal(sequence.length, 6);
    for (let i = 1; i < sequence.length; i++) {
        assert.notEqual(sequence[i], sequence[i - 1], `course repeated back to back: ${sequence.join(',')}`);
    }
});

test('a 3-hour evening window packs multiple sessions instead of one per day', async () => {
    const prefs = {
        ...PREFS,
        preferred_start: '18:00',
        preferred_end: '21:00',
        max_daily_minutes: 180,
        study_days: 'Monday,Tuesday'
    };
    const tasks = Array.from({ length: 6 }, (_, i) => task({ title: `Work ${i}`, estimated_minutes: 50 }));
    const { sessions } = await schedule(tasks, prefs);
    const monday = distinctSessions(sessions).filter((s) => s.day_index === 0);
    assert.equal(monday.length, 3, `expected 3 sessions on Monday, got ${monday.length}`);
});

test('packed leftover time still uses the assigned session length', async () => {
    const prefs = {
        ...PREFS,
        preferred_start: '18:00',
        preferred_end: '21:00',
        max_daily_minutes: 180
    };
    const tasks = Array.from({ length: 6 }, (_, i) => task({ title: `Work ${i}`, estimated_minutes: 50 }));
    const { sessions } = await schedule(tasks, prefs);
    for (const s of distinctSessions(sessions)) {
        assert.equal(s.end_minutes - s.start_minutes, prefs.session_length);
    }
});

test('the daily limit holds even with lots of work', async () => {
    const tasks = Array.from({ length: 12 }, (_, i) => task({ title: `Reading ${i}`, estimated_minutes: 50 }));
    const { sessions } = await schedule(tasks, { ...PREFS, max_daily_minutes: 100 });
    assert.equal(distinctSessions(sessions).length, 12);
});

test('work that does not fit is reported as a warning, not dropped silently', async () => {
    const prefs = { ...PREFS, study_days: 'Monday', preferred_start: '18:30', preferred_end: '19:30' };
    const tasks = Array.from({ length: 20 }, (_, i) => task({ title: `Chapter ${i}`, estimated_minutes: 50 }));
    const { slots } = buildSlotsAndDateMap(prefs, { today: MONDAY, nowMinutes: 0 });
    const { sessions, warnings, unscheduledMinutes } = await schedule(tasks, prefs);
    assert.equal(distinctSessions(sessions).length, slots.length); // one session per Monday in the planning window
    assert.equal(warnings.length, tasks.length - slots.length);
    assert.equal(unscheduledMinutes, 50 * (tasks.length - slots.length));
    assert.match(warnings[0], /Could not fit a 50-minute session/);
});

test('a title containing "|" or a line break is still scheduled', async () => {
    const odd = task({ title: 'Part 1 | Basics\nand more', estimated_minutes: 50 });
    const plain = task({ title: 'Plain', estimated_minutes: 50 });
    const { sessions } = await schedule([odd, plain]);
    assert.deepEqual(new Set(sessions.map((s) => s.task_id)), new Set([odd.id, plain.id]));
});

test('nothing is scheduled earlier today than now', async () => {
    const { sessions } = await schedule([task({ estimated_minutes: 50 })], PREFS, 20 * 60);
    const first = [...sessions].sort((a, b) => order(a) - order(b))[0];
    assert.ok(first.day_index > 0 || first.start_minutes >= 20 * 60);
});
