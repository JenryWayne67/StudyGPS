// backend/lib/scheduling.js
//
// The schedule's building blocks that don't touch the database: turning
// study-hour preferences into free time slots, and running the C++ scheduler
// (cpp_engine/scheduler.cpp) over tasks and slots. backend/routes/schedule.js
// gathers the user's data and stores the result; tests/ check these directly.

const { runEngine, engineField } = require('./runEngine');

const DAYS_TO_PLAN = 90; // cover ordinary term deadlines while bounding engine work
const NO_DEADLINE_DAYS = 10000;

function parseDaySchedule(raw) {
    if (!raw) return {};
    try {
        const parsed = JSON.parse(raw);
        return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (err) {
        return {};
    }
}

// This day's actual study window: its own entry in day_schedule if the
// user set one (e.g. Saturday -> 2:30pm-10:00pm), otherwise the account-wide
// preferred_start/preferred_end fallback. This is the fix for schedules
// that ignored per-day hours and used one flat window for every day.
function getDayWindow(preferences, dayLabel) {
    const override = preferences.day_schedule && preferences.day_schedule[dayLabel];
    if (override && override.start && override.end) {
        return { start: override.start, end: override.end };
    }
    return { start: preferences.preferred_start, end: preferences.preferred_end };
}

function getDayWindows(preferences, dayLabel) {
    const override = preferences.day_schedule && preferences.day_schedule[dayLabel];
    if (override && Array.isArray(override.windows)) return override.windows;
    return [getDayWindow(preferences, dayLabel)];
}

function getDayTarget(preferences, dayLabel) {
    const override = preferences.day_schedule && preferences.day_schedule[dayLabel];
    const value = override && override.target_minutes != null ? Number(override.target_minutes) : NaN;
    return Number.isInteger(value) && value >= 0 ? value : preferences.max_daily_minutes;
}

// "HH:MM" -> minutes since midnight
function timeToMinutes(hhmm) {
    const [h, m] = String(hhmm).split(':').map(Number);
    return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

// minutes since midnight -> "HH:MM". Past midnight of a study night it keeps
// counting (25:10 = 1:10am), so the session stays on that night's date.
function minutesToTime(totalMinutes) {
    const h = Math.floor(totalMinutes / 60);
    const m = totalMinutes % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// Local calendar date -> "YYYY-MM-DD". Deliberately NOT toISOString(),
// which converts to UTC first - for a server running in a timezone ahead
// of UTC (e.g. UTC+6:30), local midnight for "tomorrow" is still today's
// date in UTC, and that mismatch was silently storing every session under
// a date one day earlier than its actual dayLabel/weekday. frontend/
// schedule.html's toDateStr() must build dates the same way, or the two
// will disagree by a day again.
function formatDate(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, '0');
    const d = String(date.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

// "Today" and the current time as the user's browser sees them (sent by the
// Regenerate buttons). The server runs in another time zone (Render uses
// UTC), which put "today" on the wrong date near midnight and made "times
// already past" wrong. Falls back to the server's own clock.
function readClock(body) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String((body && body.today) || ''));
    const nowMinutes = Number(body && body.now_minutes);
    if (match && Number.isInteger(nowMinutes) && nowMinutes >= 0 && nowMinutes < 1440) {
        return { today: new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])), nowMinutes };
    }
    const now = new Date();
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    return { today, nowMinutes: now.getHours() * 60 + now.getMinutes() };
}

// A day's start/end is when the user is AVAILABLE, not a promise that
// every one of those minutes should be filled with back-to-back sessions.
// Weekend days (Saturday and Sunday) with a long window make room for
// lunch and dinner, not just the short inter-session breaks. Weekdays
// stay packed: an evening like 6:00-9:00pm is the study block, not a
// day that happens to include dinner.
const WEEKEND_DAYS = new Set(['Saturday', 'Sunday']);
const LUNCH_BREAK_START_MINUTES = timeToMinutes('12:00'); // 12:00 PM
const LUNCH_BREAK_END_MINUTES = timeToMinutes('13:30');   // 1:30 PM
const LONG_BREAK_START_MINUTES = timeToMinutes('18:00'); // 6:00 PM
const LONG_BREAK_END_MINUTES = timeToMinutes('19:30');   // 7:30 PM
const MIN_USABLE_SEGMENT_MINUTES = 30; // a sliver shorter than this isn't worth its own session

function splitAroundBreak(startMinutes, endMinutes, breakStart, breakEnd) {
    // Only carve out the meal when the window genuinely SPANS it -
    // usable study time before AND after. A 3-hour evening that starts
    // at 6:00pm is the study block the user offered, not a long afternoon
    // that happens to include dinner.
    const spansBreak = (breakStart - startMinutes) >= MIN_USABLE_SEGMENT_MINUTES
        && (endMinutes - breakEnd) >= MIN_USABLE_SEGMENT_MINUTES;
    if (!spansBreak) {
        return [{ startMinutes, endMinutes }];
    }

    const beforeEnd = Math.min(endMinutes, breakStart);
    const afterStart = Math.max(startMinutes, breakEnd);

    const segments = [];
    if (beforeEnd - startMinutes >= MIN_USABLE_SEGMENT_MINUTES) {
        segments.push({ startMinutes, endMinutes: beforeEnd });
    }
    if (endMinutes - afterStart >= MIN_USABLE_SEGMENT_MINUTES) {
        segments.push({ startMinutes: afterStart, endMinutes });
    }

    // Both sides too small to bother with (e.g. someone's only free time
    // IS the meal slot) - keep the original window rather than losing the day.
    if (segments.length === 0) {
        return [{ startMinutes, endMinutes }];
    }
    return segments;
}

function splitAroundLongBreak(startMinutes, endMinutes, dayLabel) {
    if (!WEEKEND_DAYS.has(dayLabel)) {
        return [{ startMinutes, endMinutes }];
    }
    const meals = [
        [LUNCH_BREAK_START_MINUTES, LUNCH_BREAK_END_MINUTES],
        [LONG_BREAK_START_MINUTES, LONG_BREAK_END_MINUTES]
    ];
    let segments = [{ startMinutes, endMinutes }];
    for (const [breakStart, breakEnd] of meals) {
        segments = segments.flatMap((seg) =>
            splitAroundBreak(seg.startMinutes, seg.endMinutes, breakStart, breakEnd));
    }
    return segments;
}

const MINUTES_PER_DAY = 1440;

// Build one or more SLOTs per study day for the next DAYS_TO_PLAN days
// starting today (dayIndex 0), each day with its own hours (day_schedule).
// Saturday and Sunday also split around lunch and dinner.
//
// A window that ends before it starts runs past midnight (e.g. 8:30pm-2am).
// The whole night stays on its study day - same date, same daily limit - with
// times past midnight counted on from 24:00 (so a session can run across
// midnight), and stops where the next day's own hours begin. Nothing is
// scheduled earlier today than the current time; last night's window still
// counts for whatever of it is left after midnight.
function buildSlotsAndDateMap(preferences, clock) {
    const studyDays = new Set(
        (preferences.study_days || '')
            .split(',')
            .map((d) => d.trim())
            .filter(Boolean)
    );

    const dateFor = (dayIndex) => {
        const date = new Date(clock.today);
        date.setDate(date.getDate() + dayIndex);
        return date;
    };

    // Each day may have several available windows and its own study target.
    const windowsFor = (dayIndex) => {
        const dayLabel = dateFor(dayIndex).toLocaleDateString('en-US', { weekday: 'long' });
        if (!studyDays.has(dayLabel)) return [];
        const target = getDayTarget(preferences, dayLabel);
        if (target <= 0) return [];
        return getDayWindows(preferences, dayLabel).map((hours) => {
            const start = timeToMinutes(hours.start);
            let end = timeToMinutes(hours.end);
            if (end < start) end += MINUTES_PER_DAY;
            return { dayLabel, start, end, target };
        }).sort((a, b) => a.start - b.start);
    };

    const dateByDayIndex = new Map();
    for (let dayIndex = -1; dayIndex < DAYS_TO_PLAN; dayIndex++) {
        dateByDayIndex.set(dayIndex, formatDate(dateFor(dayIndex)));
    }

    const earliestToday = Math.ceil(clock.nowMinutes / 5) * 5;
    const slots = [];

    for (let dayIndex = -1; dayIndex < DAYS_TO_PLAN; dayIndex++) {
        for (const window of windowsFor(dayIndex)) {
            let { start, end } = window;
            const next = windowsFor(dayIndex + 1)[0];
            if (end > MINUTES_PER_DAY && next) end = Math.min(end, MINUTES_PER_DAY + next.start);
            const pastUntil = dayIndex === -1 ? MINUTES_PER_DAY + earliestToday : dayIndex === 0 ? earliestToday : 0;
            start = Math.max(start, pastUntil);
            if (end <= start) continue;
            for (const seg of splitAroundLongBreak(start, end, window.dayLabel)) {
                slots.push({
                    dayLabel: window.dayLabel,
                    dayIndex,
                    startMinutes: seg.startMinutes,
                    endMinutes: seg.endMinutes,
                    dailyTarget: window.target
                });
            }
        }
    }

    return { slots, dateByDayIndex };
}

function daysUntil(deadline, today) {
    if (!deadline) return NO_DEADLINE_DAYS;
    // "YYYY-MM-DD" as a local calendar date (new Date("2026-09-14") would be
    // midnight UTC, a day off in some time zones).
    const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(deadline));
    const due = match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : new Date(deadline);
    if (Number.isNaN(due.getTime())) return NO_DEADLINE_DAYS;
    const diffMs = due.getTime() - today.getTime();
    return Math.round(diffMs / (1000 * 60 * 60 * 24)); // may be negative if overdue
}

// Run cpp_engine/scheduler.exe: pipe CONFIG/TASK/SLOT lines in, read
// scheduled sessions (key=value) back out - same Node<->C++ boundary
// convention as runSectionTaskManager() in materials.js.
async function runScheduler({ preferences, tasks, slots, today }) {
    const lines = [];
    lines.push(['CONFIG', preferences.session_length, preferences.break_length, preferences.max_daily_minutes, DAYS_TO_PLAN].join('|'));

    for (const task of tasks) {
        lines.push([
            'TASK',
            task.id,
            engineField(task.title),
            task.estimated_minutes || 0,
            task.priority || 0,
            daysUntil(task.deadline, today),
            task.difficulty || 1,
            task.start_page ?? -1,
            task.end_page ?? -1,
            // Same-material tasks (same PDF) must stay in page order - see
            // buildStreams() in scheduler.cpp. Empty
            // string (not 0/null) so a task with no material never
            // "matches" another one that also has no material.
            task.material_id != null ? task.material_id : '',
            // 1 = the user set this duration themselves, so the engine keeps
            // it exact (full sessions + a shorter last one) instead of
            // using the account session length as the block size.
            task.minutes_customized ? 1 : 0,
            // A course's PDFs are scheduled one after another, in upload
            // order - one lecture file finished before the next starts.
            task.course_id != null ? task.course_id : ''
        ].join('|'));
    }

    for (const slot of slots) {
        lines.push(['SLOT', engineField(slot.dayLabel), slot.dayIndex, slot.startMinutes, slot.endMinutes, slot.dailyTarget ?? preferences.max_daily_minutes].join('|'));
    }

    const input = lines.join('\n') + '\n';
    const stdout = await runEngine('scheduler', input);

    const sessions = [];
    const warnings = [];
    let unscheduledMinutes = 0;
    let deadlineShortfallMinutes = 0;
    const sessionRe = /task_id=(\S+)\s+day_index=(-?\d+)\s+day_label=(\S+)\s+start_minutes=(\d+)\s+end_minutes=(\d+)\s+start_page=(-?\d+)\s+end_page=(-?\d+)\s+part=(\d+)\s+total_parts=(\d+)/;
    const warningRe = /^warning=(.*)$/;

    for (const rawLine of stdout.split('\n')) {
        // Windows builds end lines with \r\n; without this, warningRe's "$"
        // never matched there and every "couldn't fit" warning was lost.
        const line = rawLine.replace(/\r$/, '');
        const m = line.match(sessionRe);
        if (m) {
            sessions.push({
                task_id: Number(m[1]),
                day_index: Number(m[2]),
                day_label: m[3],
                start_minutes: Number(m[4]),
                end_minutes: Number(m[5]),
                start_page: Number(m[6]),
                end_page: Number(m[7]),
                part: Number(m[8]),
                total_parts: Number(m[9])
            });
            continue;
        }
        const w = line.match(warningRe);
        if (w) warnings.push(w[1]);
        if (line.startsWith('unscheduled_minutes=')) unscheduledMinutes = Number(line.slice(20)) || 0;
        if (line.startsWith('deadline_shortfall_minutes=')) deadlineShortfallMinutes = Number(line.slice(27)) || 0;
    }

    return { sessions, warnings, unscheduledMinutes, deadlineShortfallMinutes };
}

function sessionDurationMinutes(row) {
    return Math.max(0, timeToMinutes(row.end_time) - timeToMinutes(row.start_time));
}

function isHeldSession(row, today, nowMinutes) {
    return !!(row.completed || row.fixed || row.date < today ||
        (row.date === today && timeToMinutes(row.start_time) <= nowMinutes));
}

// Work still to place after keeping past/completed/fixed sessions: leftover
// minutes, and leftover pages after the last held page of a PDF.
function remainingTask(task, heldRows) {
    const held = heldRows.filter((row) => Number(row.task_id) === Number(task.id));
    if (!held.length) return task;
    const remainingMinutes = Math.max(0, (task.estimated_minutes || 0) -
        held.reduce((n, row) => n + sessionDurationMinutes(row), 0));
    const hasPages = task.start_page != null && task.end_page != null &&
        Number(task.start_page) >= 0 && Number(task.end_page) >= Number(task.start_page);
    if (hasPages) {
        const maxEnd = held.reduce((max, row) => {
            const end = Number(row.end_page);
            return Number.isFinite(end) && end >= 0 ? Math.max(max, end) : max;
        }, Number(task.start_page) - 1);
        const start = maxEnd + 1;
        if (start > Number(task.end_page) || remainingMinutes <= 0) return null;
        return { ...task, start_page: start, estimated_minutes: remainingMinutes };
    }
    if (remainingMinutes <= 0) return null;
    return { ...task, estimated_minutes: remainingMinutes };
}

module.exports = {
    DAYS_TO_PLAN,
    LUNCH_BREAK_START_MINUTES,
    LUNCH_BREAK_END_MINUTES,
    LONG_BREAK_START_MINUTES,
    LONG_BREAK_END_MINUTES,
    parseDaySchedule,
    getDayWindow,
    getDayWindows,
    getDayTarget,
    timeToMinutes,
    minutesToTime,
    formatDate,
    readClock,
    splitAroundLongBreak,
    buildSlotsAndDateMap,
    daysUntil,
    runScheduler,
    isHeldSession,
    remainingTask
};
