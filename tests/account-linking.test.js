// Google sign-in and existing accounts (upsertGoogleUser in backend/lib/users.js),
// against a fresh throwaway database - never the real one.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studygps-test-'));
process.env.TURSO_DATABASE_URL = `file:${path.join(dir, 'test.db')}`;
process.env.TURSO_AUTH_TOKEN = 'unused-for-a-local-file';

const { db, client } = require('../backend/lib/db');
const { upsertGoogleUser, AccountLinkError } = require('../backend/lib/users');
const { TursoSessionStore } = require('../backend/lib/sessionStore');

const store = new TursoSessionStore(client);
const saveSession = (sid, userId) => new Promise((resolve, reject) =>
    store.set(sid, { cookie: { expires: new Date(Date.now() + 1e7) }, passport: { user: userId } }, (e) => (e ? reject(e) : resolve())));
const loadSession = (sid) => new Promise((resolve, reject) =>
    store.get(sid, (e, s) => (e ? reject(e) : resolve(s))));
const google = (fields) => ({ name: 'Someone', emailVerified: true, ...fields });

test.before(async () => {
    await client.executeMultiple(fs.readFileSync(path.join(__dirname, '../database/schema.sql'), 'utf8'));
});
test.after(() => {
    client.close();
    try {
        fs.rmSync(dir, { recursive: true, force: true });
    } catch (err) {
        // Windows may still hold the database file for a moment; it's a temp folder anyway.
    }
});

test('a new Google user gets a new account', async () => {
    const user = await upsertGoogleUser(db, google({ googleId: 'g-new', email: 'new@example.com' }));
    assert.equal(user.google_id, 'g-new');
    assert.equal(user.email, 'new@example.com');
});

test('a returning Google user gets the same account', async () => {
    const first = await upsertGoogleUser(db, google({ googleId: 'g-back', email: 'back@example.com' }));
    const again = await upsertGoogleUser(db, google({ googleId: 'g-back', email: 'back@example.com' }));
    assert.equal(again.id, first.id);
});

test("an account pre-registered with someone's email is taken back by its real owner", async () => {
    // The attacker signs up with the victim's email and a password, and stays logged in.
    const { lastInsertRowid } = await client.execute({
        sql: `INSERT INTO users (name, email, password_hash) VALUES ('Attacker', 'victim@example.com', 'scrypt:aa:bb')`,
        args: []
    });
    const id = Number(lastInsertRowid);
    await saveSession('attacker-session', id);
    await saveSession('someone-else', 999);

    let signedOut = null;
    const user = await upsertGoogleUser(
        db,
        google({ googleId: 'g-victim', email: 'victim@example.com' }),
        { onPasswordRemoved: async (userId) => { signedOut = userId; await store.destroyForUser(userId); } }
    );

    assert.equal(user.id, id);
    assert.equal(user.google_id, 'g-victim');
    assert.equal(user.password_hash, null, "the attacker's password must stop working");
    assert.equal(signedOut, id);
    assert.equal(await loadSession('attacker-session'), null, "the attacker's session must end");
    assert.ok(await loadSession('someone-else'), "other users' sessions are untouched");
});

test('an email Google has not verified cannot join an existing account', async () => {
    await upsertGoogleUser(db, google({ googleId: 'g-owner', email: 'owner@example.com' }));
    await client.execute({ sql: `INSERT INTO users (name, email) VALUES ('Seeded', 'seeded@example.com')`, args: [] });
    await assert.rejects(
        upsertGoogleUser(db, google({ googleId: 'g-unverified', email: 'seeded@example.com', emailVerified: false })),
        (err) => err instanceof AccountLinkError && err.code === 'unverified_email'
    );
});

test('an email already used by another Google account cannot be taken over', async () => {
    await upsertGoogleUser(db, google({ googleId: 'g-first', email: 'shared@example.com' }));
    await assert.rejects(
        upsertGoogleUser(db, google({ googleId: 'g-second', email: 'shared@example.com' })),
        (err) => err instanceof AccountLinkError && err.code === 'linked_elsewhere'
    );
});
