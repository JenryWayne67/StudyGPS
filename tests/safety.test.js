// Small protective helpers: HTML escaping, rate limiting, users' own clocks.

const test = require('node:test');
const assert = require('node:assert/strict');
const { escapeHtml } = require('../backend/lib/escapeHtml');
const { rateLimit } = require('../backend/lib/rateLimit');
const { ymd, wallClock } = require('../backend/lib/wallClock');

test('HTML special characters are escaped', () => {
    assert.equal(
        escapeHtml(`<img src=x onerror="alert('hi')">&`),
        '&lt;img src=x onerror=&quot;alert(&#39;hi&#39;)&quot;&gt;&amp;'
    );
    assert.equal(escapeHtml(null), '');
    assert.equal(escapeHtml(42), '42');
});

test("the page and server escapers agree", () => {
    // frontend/javascript/theme.js defines the browser copy as a global.
    const src = require('fs').readFileSync(require.resolve('../frontend/javascript/theme.js'), 'utf8');
    const body = src.slice(src.indexOf('function escapeHtml'), src.indexOf('(function () {'));
    const browserEscape = new Function(`${body}; return escapeHtml;`)();
    for (const s of ['<b>"x" & \'y\'</b>', 'plain', '']) assert.equal(browserEscape(s), escapeHtml(s));
});

function call(limiter, req) {
    let status = 200;
    let body = null;
    const res = {
        set() {},
        status(code) { status = code; return this; },
        json(b) { body = b; }
    };
    let passed = false;
    limiter(req, res, () => { passed = true; });
    return { passed, status, body };
}

test('rate limits block after the maximum, per signed-in user', () => {
    const limiter = rateLimit({ windowMs: 60000, max: 2, keyPrefix: `t${Math.random()}`, message: 'slow down' });
    const alice = { user: { id: 1 }, ip: '10.0.0.1' };
    const bob = { user: { id: 2 }, ip: '10.0.0.1' }; // same school network
    assert.equal(call(limiter, alice).passed, true);
    assert.equal(call(limiter, alice).passed, true);
    const blocked = call(limiter, alice);
    assert.equal(blocked.passed, false);
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.error, 'slow down');
    assert.equal(call(limiter, bob).passed, true, 'one user must not use up another user\'s allowance');
});

test('rate limits fall back to the IP address when signed out', () => {
    const limiter = rateLimit({ windowMs: 60000, max: 1, keyPrefix: `t${Math.random()}` });
    assert.equal(call(limiter, { ip: '1.1.1.1' }).passed, true);
    assert.equal(call(limiter, { ip: '1.1.1.1' }).passed, false);
    assert.equal(call(limiter, { ip: '2.2.2.2' }).passed, true);
});

test('calendar days roll over months and years', () => {
    assert.equal(ymd(2026, 3, 0), '2026-02-28');
    assert.equal(ymd(2026, 12, 32), '2027-01-01');
});

test("a user's wall clock follows their time zone", () => {
    const sixPmUtc = new Date('2026-11-30T18:00:00Z');
    assert.deepEqual(wallClock('Asia/Yangon', sixPmUtc), { today: '2026-12-01', yesterday: '2026-11-30', nowMinutes: 30 });
    assert.deepEqual(wallClock('America/New_York', sixPmUtc), { today: '2026-11-30', yesterday: '2026-11-29', nowMinutes: 13 * 60 });
    assert.deepEqual(wallClock('UTC', sixPmUtc), { today: '2026-11-30', yesterday: '2026-11-29', nowMinutes: 18 * 60 });
});

test("an unknown or missing time zone uses the server's clock", () => {
    const now = new Date();
    const server = wallClock(null, now);
    assert.deepEqual(wallClock('Not/AZone', now), server);
    assert.equal(server.nowMinutes, now.getHours() * 60 + now.getMinutes());
});
