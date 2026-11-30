// backend/lib/wallClock.js
//
// What time and date it is for a user, in their own time zone - used by the
// email reminders in server.js. Tested in tests/wallClock.test.js.

// "YYYY-MM-DD" for a calendar day given as UTC year/month/day numbers.
function ymd(y, m, d) {
    const date = new Date(Date.UTC(y, m - 1, d));
    return date.toISOString().slice(0, 10);
}

// The user's own wall clock: today's date, yesterday's date and minutes
// since midnight in their saved time zone (user_preferences.timezone, set by
// the browser - see frontend/javascript/theme.js). The server runs on UTC on
// Render, so using its clock sent reminders hours early or late. Users with
// no saved time zone yet fall back to the server's clock, as before.
function wallClock(timeZone, now) {
    let y, m, d, hour, minute;
    try {
        if (!timeZone) throw new Error('no time zone');
        const parts = {};
        for (const p of new Intl.DateTimeFormat('en-US', {
            timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
            hour: 'numeric', minute: 'numeric', hourCycle: 'h23'
        }).formatToParts(now)) parts[p.type] = Number(p.value);
        ({ year: y, month: m, day: d, hour, minute } = parts);
    } catch (err) {
        y = now.getFullYear(); m = now.getMonth() + 1; d = now.getDate();
        hour = now.getHours(); minute = now.getMinutes();
    }
    return { today: ymd(y, m, d), yesterday: ymd(y, m, d - 1), nowMinutes: (hour % 24) * 60 + minute };
}

module.exports = { ymd, wallClock };
