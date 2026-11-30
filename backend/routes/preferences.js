// backend/routes/preferences.js
//
// Per-user preferences: dark_mode, study days/times, and now a per-day
// schedule override (day_schedule) so "6:30-10:00pm on weekdays but
// 2:30-10:00pm on weekends" is actually stored, not collapsed into one
// flat start/end for every day. Backs frontend/javascript/theme.js (dark
// mode) and interview.html/settings.html (study hours).
//
// preferred_start/preferred_end remain as the fallback used for any
// study day that has no entry in day_schedule (e.g. an older client that
// never sent per-day times, or a day added to study_days without its own
// hours yet) - see backend/routes/schedule.js's getDayWindow().

const express = require('express');
const { requireAuth } = require('../middleware/requireAuth');
const { db } = require('../lib/db');

const router = express.Router();

router.use(requireAuth);

const DEFAULTS = {
    study_days: 'Monday,Tuesday,Wednesday,Thursday,Friday',
    preferred_start: '18:00',
    preferred_end: '21:00',
    day_schedule: {},
    session_length: 50,
    break_length: 10,
    max_daily_minutes: 120,
    dark_mode: 0,
    email_notifications: 0,
    timezone: null
};

// An IANA time zone name the server's Intl actually knows ("Asia/Yangon"),
// or null for anything else.
function validTimeZone(tz) {
    if (typeof tz !== 'string' || !tz || tz.length > 64) return null;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return tz;
    } catch (err) {
        return null;
    }
}

function parseDaySchedule(raw) {
    if (!raw) return {};
    if (typeof raw === 'object') return raw; // already an object (e.g. from `current`)
    try {
        const parsed = JSON.parse(raw);
        return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (err) {
        return {};
    }
}

const DAY_NAMES = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const VALID_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
function validateDaySchedule(schedule) {
    if (!schedule || typeof schedule !== 'object' || Array.isArray(schedule)) return false;
    return Object.entries(schedule).every(([day, entry]) => {
        if (!DAY_NAMES.includes(day) || !entry || typeof entry !== 'object') return false;
        if (entry.target_minutes !== undefined && (!Number.isInteger(Number(entry.target_minutes)) || Number(entry.target_minutes) < 0 || Number(entry.target_minutes) > 960)) return false;
        const windows = entry.windows || (entry.start && entry.end ? [{ start: entry.start, end: entry.end }] : []);
        if (!Array.isArray(windows) || windows.length > 4) return false;
        const ranges = windows.map((w) => {
            if (!w || !VALID_TIME.test(w.start) || !VALID_TIME.test(w.end) || w.start === w.end) return null;
            const toMinutes = (s) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3));
            const start = toMinutes(w.start), end = toMinutes(w.end);
            return [start, end < start ? end + 1440 : end];
        });
        if (ranges.includes(null)) return false;
        ranges.sort((a, b) => a[0] - b[0]);
        return ranges.every((r, i) => i === 0 || r[0] >= ranges[i - 1][1]);
    });
}

function shapeRow(row) {
    const merged = { ...DEFAULTS, ...(row || {}) };
    return {
        study_days: merged.study_days ?? DEFAULTS.study_days,
        preferred_start: merged.preferred_start || DEFAULTS.preferred_start,
        preferred_end: merged.preferred_end || DEFAULTS.preferred_end,
        day_schedule: parseDaySchedule(merged.day_schedule),
        session_length: merged.session_length || DEFAULTS.session_length,
        break_length: merged.break_length ?? DEFAULTS.break_length,
        max_daily_minutes: merged.max_daily_minutes || DEFAULTS.max_daily_minutes,
        dark_mode: !!merged.dark_mode,
        email_notifications: !!merged.email_notifications,
        timezone: merged.timezone || null
    };
}

// GET /api/preferences
// Returns the full set of study-time preferences (used by schedule.html's
// hours editor) plus dark_mode (used by theme.js) - defaults filled in for
// any user who hasn't saved preferences yet. day_schedule is returned as a
// parsed object: { "Monday": { "start": "18:00", "end": "21:00" }, ... }.
router.get('/', async (req, res) => {
    try {
        const row = await db.prepare(`
            SELECT study_days, preferred_start, preferred_end, day_schedule, session_length, break_length, max_daily_minutes, dark_mode, email_notifications, timezone
            FROM user_preferences WHERE user_id = ?
        `).get(req.user.id);

        res.json({ success: true, ...shapeRow(row) });
    } catch (error) {
        console.error('Get preferences error:', error);
        res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' });
    }
});

// PUT /api/preferences
// Accepts any subset of { dark_mode, study_days, preferred_start,
// preferred_end, day_schedule, session_length, break_length,
// max_daily_minutes } and merges it into the user's existing row
// (creating one on first write).
// study_days may be sent as an array (["Monday", "Tuesday"]) or a
// pre-joined CSV string - schedule.js's scheduler input reads it as CSV.
// day_schedule, when sent, should be an object keyed by day name with
// { start, end } in 24-hour "HH:MM" - any day not present falls back to
// preferred_start/preferred_end when the schedule is generated.
router.put('/', async (req, res) => {
    try {
        const userId = req.user.id;

        const existing = await db.prepare(`
            SELECT study_days, preferred_start, preferred_end, day_schedule, session_length, break_length, max_daily_minutes, dark_mode, email_notifications, timezone
            FROM user_preferences WHERE user_id = ?
        `).get(userId);

        const current = shapeRow(existing);
        const body = req.body || {};

        const next = {
            study_days: Array.isArray(body.study_days) ? body.study_days.join(',') : (body.study_days ?? current.study_days),
            preferred_start: body.preferred_start ?? current.preferred_start,
            preferred_end: body.preferred_end ?? current.preferred_end,
            day_schedule: body.day_schedule && typeof body.day_schedule === 'object' ? body.day_schedule : current.day_schedule,
            session_length: body.session_length != null ? Number(body.session_length) : current.session_length,
            break_length: body.break_length != null ? Number(body.break_length) : current.break_length,
            max_daily_minutes: body.max_daily_minutes != null ? Number(body.max_daily_minutes) : current.max_daily_minutes,
            dark_mode: body.dark_mode != null ? (body.dark_mode ? 1 : 0) : (current.dark_mode ? 1 : 0),
            email_notifications: body.email_notifications != null ? (body.email_notifications ? 1 : 0) : (current.email_notifications ? 1 : 0)
        };

        if (!validateDaySchedule(next.day_schedule)) {
            return res.status(400).json({ success: false, error: 'Check each day’s available times and study target.' });
        }

        const daySchedJson = JSON.stringify(next.day_schedule || {});

        if (existing) {
            await db.prepare(`
                UPDATE user_preferences
                SET study_days = ?, preferred_start = ?, preferred_end = ?, day_schedule = ?,
                    session_length = ?, break_length = ?, max_daily_minutes = ?, dark_mode = ?, email_notifications = ?
                WHERE user_id = ?
            `).run(
                next.study_days, next.preferred_start, next.preferred_end, daySchedJson,
                next.session_length, next.break_length, next.max_daily_minutes, next.dark_mode, next.email_notifications,
                userId
            );
        } else {
            await db.prepare(`
                INSERT INTO user_preferences
                    (user_id, study_days, preferred_start, preferred_end, day_schedule, session_length, break_length, max_daily_minutes, dark_mode, email_notifications)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
                userId, next.study_days, next.preferred_start, next.preferred_end, daySchedJson,
                next.session_length, next.break_length, next.max_daily_minutes, next.dark_mode, next.email_notifications
            );
        }

        res.json({ success: true, ...shapeRow(next) });
    } catch (error) {
        console.error('Update preferences error:', error);
        res.status(500).json({ success: false, error: 'Something went wrong on our side. Please try again.' });
    }
});

// PUT /api/preferences/timezone  { timezone: "Asia/Yangon" }
// theme.js sends the browser's time zone whenever it differs from the
// stored one, so email reminders go out at the user's own local time (the
// server's clock is UTC on Render). Only updates an existing row: creating
// one here would mark the user as having finished the interview (see
// hasCompletedOnboarding in backend/lib/users.js).
router.put('/timezone', async (req, res) => {
    try {
        const timezone = validTimeZone((req.body || {}).timezone);
        if (!timezone) {
            return res.status(400).json({ success: false, error: 'Unknown time zone.' });
        }
        await db.prepare(`UPDATE user_preferences SET timezone = ? WHERE user_id = ?`).run(timezone, req.user.id);
        res.json({ success: true, timezone });
    } catch (error) {
        console.error('Update time zone error:', error);
        res.status(500).json({ success: false, error: 'Could not save your time zone.' });
    }
});

module.exports = router;
module.exports.validateDaySchedule = validateDaySchedule;
