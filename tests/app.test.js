// End to end: starts the real server (server.js) on a fresh throwaway database
// and walks through what a student does - sign in, set study hours, upload and
// analyze a PDF, build and rearrange the schedule, finish a task, log out.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { makePdf } = require('./helpers/makePdf');

const ROOT = path.join(__dirname, '..');

// Starts server.js with its own empty database; resolves once it answers.
async function startServer(extraEnv = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studygps-app-'));
    const port = 40000 + Math.floor(Math.random() * 20000);
    const env = {
        ...process.env,
        PORT: String(port),
        TURSO_DATABASE_URL: `file:${path.join(dir, 'app.db')}`,
        TURSO_AUTH_TOKEN: 'unused-for-a-local-file',
        SESSION_SECRET: 'test-session-secret-0123456789abcdef',
        // Present but empty, so values in a local .env file are not used.
        GOOGLE_CLIENT_ID: '',
        GOOGLE_CLIENT_SECRET: '',
        SMTP_HOST: '',
        NODE_ENV: '',
        RENDER: '',
        ...extraEnv
    };
    const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', (d) => { log += d; });
    child.stderr.on('data', (d) => { log += d; });

    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 100; i++) {
        if (child.exitCode != null) throw new Error(`server exited early:\n${log}`);
        try {
            if ((await fetch(`${base}/api/health`)).ok) break;
        } catch (err) {
            await new Promise((r) => setTimeout(r, 100));
        }
    }
    return {
        base,
        log: () => log,
        stop() {
            child.kill();
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { /* Windows file lock */ }
        }
    };
}

// A tiny browser: keeps the login cookie between requests.
function browser(base) {
    let cookie = '';
    return async function request(method, url, body) {
        const headers = cookie ? { cookie } : {};
        let payload;
        if (body instanceof FormData) payload = body;
        else if (body !== undefined) {
            headers['content-type'] = 'application/json';
            payload = JSON.stringify(body);
        }
        const res = await fetch(base + url, { method, headers, body: payload, redirect: 'manual' });
        const set = res.headers.getSetCookie();
        if (set.length) cookie = set.map((c) => c.split(';')[0]).join('; ');
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch (err) { /* not JSON */ }
        return { status: res.status, headers: res.headers, json, text };
    };
}

test('a student can go from sign-in to a finished study session', async (t) => {
    const server = await startServer();
    t.after(() => server.stop());
    const request = browser(server.base);

    await t.test('demo login works on a developer machine', async () => {
        const res = await request('GET', '/api/auth/dev-login');
        assert.equal(res.status, 302);
        const me = await request('GET', '/api/auth/me');
        assert.equal(me.status, 200);
        assert.equal(me.json.loggedIn, true);
        assert.equal(me.json.needsInterview, true);
    });

    await t.test('pages carry the security headers', async () => {
        const res = await request('GET', '/dashboard.html');
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('x-powered-by'), null);
    });

    await t.test('study hours and time zone are saved', async () => {
        const prefs = await request('PUT', '/api/preferences', {
            study_days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'],
            preferred_start: '18:30',
            preferred_end: '22:30',
            session_length: 50,
            break_length: 10,
            max_daily_minutes: 120
        });
        assert.equal(prefs.json.success, true);
        assert.equal((await request('PUT', '/api/preferences/timezone', { timezone: 'Asia/Yangon' })).json.timezone, 'Asia/Yangon');
        assert.equal((await request('PUT', '/api/preferences/timezone', { timezone: 'Mars/Base' })).status, 400);
        assert.equal((await request('GET', '/api/preferences')).json.timezone, 'Asia/Yangon');
    });

    let courseId;
    let materialId;
    await t.test('a PDF is uploaded and split into sections and tasks', async () => {
        const course = await request('POST', '/api/courses', { name: 'Biology <b>101</b>' });
        assert.equal(course.status, 201);
        courseId = course.json.course.id;

        // 30 pages in three labeled parts, one with a "|" in its heading.
        const pages = [];
        for (let p = 1; p <= 30; p++) {
            const label = p <= 10 ? '1.1 Cells' : p <= 20 ? '1.2 Genes | DNA' : '1.3 Evolution';
            pages.push(`${label}\nPage ${p} explains this topic in plenty of readable words.`);
        }
        const form = new FormData();
        form.append('course_id', String(courseId));
        form.append('pdf', new Blob([makePdf(pages)], { type: 'application/pdf' }), 'biology.pdf');
        const upload = await request('POST', '/api/materials/upload', form);
        assert.equal(upload.json.success, true, upload.text);
        materialId = upload.json.material.id;

        const processed = await request('POST', `/api/materials/${materialId}/process`);
        assert.equal(processed.json.success, true, processed.text);
        assert.equal(processed.json.task_generation_error ?? null, null);
        assert.deepEqual(
            processed.json.sections.map((s) => `${s.title} ${s.start_page}-${s.end_page}`),
            ['1.1 Cells 1-10', '1.2 Genes | DNA 11-20', '1.3 Evolution 21-30']
        );
        assert.equal(processed.json.tasks.length, 3);
    });

    await t.test('a file that is not a PDF is refused', async () => {
        const form = new FormData();
        form.append('course_id', String(courseId));
        form.append('pdf', new Blob(['hello'], { type: 'text/plain' }), 'notes.txt');
        const res = await request('POST', '/api/materials/upload', form);
        assert.equal(res.status, 400);
    });

    let sessions;
    await t.test('the schedule is generated for every section, in page order', async () => {
        const gen = await request('POST', '/api/schedule/generate', { today: '2026-11-30', now_minutes: 0 });
        assert.equal(gen.json.success, true, gen.text);
        assert.deepEqual(gen.json.warnings, []);
        sessions = gen.json.schedule;
        assert.ok(sessions.length >= 2);
        assert.ok(sessions.every((s) => s.date === '2026-11-30'), 'both sessions fit tonight');
        const pagesInOrder = [...sessions].sort((a, b) => a.start_time.localeCompare(b.start_time) || a.start_page - b.start_page);
        assert.equal(pagesInOrder[0].start_page, 1);
        assert.equal(Math.max(...sessions.map((s) => s.end_page)), 30);

        const stored = await request('GET', '/api/schedule');
        assert.equal(stored.json.success, true);
        assert.equal(stored.json.schedule.length, sessions.length);
    });

    await t.test('two sessions on the same day can switch places', async () => {
        const blocks = new Map();
        for (const s of sessions) {
            const key = `${s.start_time}-${s.end_time}`;
            if (!blocks.has(key)) blocks.set(key, []);
            blocks.get(key).push(s);
        }
        const [first, second] = [...blocks.values()].sort((a, b) => a[0].start_time.localeCompare(b[0].start_time));
        const res = await request('POST', '/api/schedule/swap', { first: first.map((s) => s.id), second: second.map((s) => s.id) });
        assert.equal(res.json.success, true, res.text);
        assert.equal(res.json.moved_earlier.start_time, first[0].start_time);
    });

    await t.test('tasks, progress and completing a task work', async () => {
        const tasks = await request('GET', '/api/tasks');
        assert.equal(tasks.json.success, true);
        const taskId = tasks.json.tasks[0].id;

        const done = await request('PATCH', `/api/tasks/${taskId}/complete`, { completed: true });
        assert.equal(done.json.success, true, done.text);

        const progress = await request('GET', '/api/progress');
        assert.equal(progress.json.success, true, progress.text);
        assert.equal(progress.json.report.tasks_total, 3);
    });

    await t.test("another account's data is out of reach", async () => {
        assert.equal((await request('GET', '/api/tasks/999999')).status, 404);
        assert.equal((await request('POST', '/api/materials/999999/process')).status, 404);
    });

    await t.test('server errors do not reveal internal details', async () => {
        const res = await request('POST', '/api/schedule/swap', { first: [1], second: 'x' });
        assert.equal(res.status, 400);
        assert.doesNotMatch(res.text, /SQLITE|at .*\.js/);
    });

    await t.test('logging out needs a POST', async () => {
        const page = await request('GET', '/api/auth/logout');
        assert.match(page.text, /method="post"/);
        assert.equal((await request('GET', '/api/auth/me')).status, 200, 'a GET must not log out');

        const out = await request('POST', '/api/auth/logout');
        assert.equal(out.status, 303);
        assert.equal((await request('GET', '/api/auth/me')).status, 401);
        assert.equal((await request('GET', '/api/tasks')).status, 401);
    });
});

test('the demo login is switched off on the live site', async (t) => {
    const server = await startServer({ GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' });
    t.after(() => server.stop());
    const res = await fetch(`${server.base}/api/auth/dev-login`, { redirect: 'manual' });
    assert.equal(res.status, 404);
});

test('the live site refuses to start with a weak session secret', async () => {
    await assert.rejects(
        startServer({ RENDER: 'true', SESSION_SECRET: 'studygps_super_secret_session_key' }),
        /SESSION_SECRET is missing, too short, or the sample value/
    );
});
