// backend/lib/users.js
//
// Shared helper: turn a Google (or Google-shaped, for dev-login) profile
// into a real row in the `users` table, creating it on first sign-in and
// keeping it updated on every sign-in after that. Used by both the real
// Google OAuth strategy and the dev-login fallback in server.js /
// backend/routes/auth.js, so both paths store users the same way.
//
// All functions here are async now (see backend/lib/db.js) - every caller
// needs to await them.

const { forgetCachedUser } = require('./userCache');

// A Google sign-in that can't be attached to the account holding its email.
// `code` goes into the login page's ?error= so it can say why.
class AccountLinkError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

// Returns the user row. `onPasswordRemoved(userId)` is called when a Google
// sign-in takes over an email/password account (see below), so the caller
// can sign out every session that account already had.
async function upsertGoogleUser(db, { googleId, name, email, emailVerified }, { onPasswordRemoved } = {}) {
    const byGoogleId = await db.prepare(`SELECT * FROM users WHERE google_id = ?`).get(googleId);
    if (byGoogleId) return byGoogleId;

    const byEmail = email
        ? await db.prepare(`SELECT * FROM users WHERE email = ?`).get(email)
        : null;

    if (byEmail) {
        // Attaching this Google login to an existing row hands that row's data
        // to whoever controls the Google account, so only do it when Google
        // has confirmed they own the email, and never steal it from another
        // Google account.
        if (!emailVerified) {
            throw new AccountLinkError('unverified_email', 'Google has not verified this email address.');
        }
        if (byEmail.google_id) {
            throw new AccountLinkError('linked_elsewhere', 'This email already belongs to a different Google account.');
        }

        // Signing up with a password never checks that the person owns the
        // email, so anyone could have created this account in advance with
        // someone else's address and a password they know. The Google owner
        // has now proven the email is theirs: the account becomes Google-only
        // and that password stops working, along with every session it had.
        // (Never overwrite a name the person already set - Google's
        // displayName isn't more authoritative than one typed into the interview.)
        const hadPassword = !!byEmail.password_hash;
        await db.prepare(`UPDATE users SET google_id = ?, password_hash = NULL WHERE id = ?`)
            .run(googleId, byEmail.id);
        forgetCachedUser(byEmail.id);
        if (hadPassword && onPasswordRemoved) await onPasswordRemoved(byEmail.id);
        return db.prepare(`SELECT * FROM users WHERE id = ?`).get(byEmail.id);
    }

    const info = await db.prepare(`
        INSERT INTO users (google_id, name, email)
        VALUES (?, ?, ?)
    `).run(googleId, name, email);

    return db.prepare(`SELECT * FROM users WHERE id = ?`).get(info.lastInsertRowid);
}

function findUserByEmail(db, email) {
    return db.prepare(`SELECT * FROM users WHERE email = ?`).get(email);
}

function findUserById(db, id) {
    return db.prepare(`SELECT * FROM users WHERE id = ?`).get(id);
}

// Create a new email/password account. Callers must already have checked
// findUserByEmail() for a collision - this always inserts.
async function createLocalUser(db, { name, email, passwordHash }) {
    const info = await db.prepare(`
        INSERT INTO users (name, email, password_hash)
        VALUES (?, ?, ?)
    `).run(name, email, passwordHash);

    return db.prepare(`SELECT * FROM users WHERE id = ?`).get(info.lastInsertRowid);
}

// The subset of a user row that's safe to send to the client / put in the
// session - never include password_hash.
function toPublicUser(user) {
    if (!user) return null;
    const { id, google_id, name, email } = user;
    return { id, google_id, name, email };
}

// A user has "completed onboarding" once they have a user_preferences row -
// the interview page is what creates that row (via PUT /api/preferences),
// so its existence is the signal that they've been through the interview
// at least once before. First-time sign-ups/sign-ins (no row yet) get sent
// to the interview; everyone else skips straight to the dashboard.
async function hasCompletedOnboarding(db, userId) {
    const row = await db.prepare(`SELECT 1 FROM user_preferences WHERE user_id = ?`).get(userId);
    return !!row;
}

// Let a user set/change their display name (e.g. from the interview page,
// where a Google sign-in's name can be edited or a dev/demo name replaced).
async function updateUserName(db, userId, name) {
    const trimmed = (name || '').trim();
    if (!trimmed) return findUserById(db, userId);
    await db.prepare(`UPDATE users SET name = ? WHERE id = ?`).run(trimmed, userId);
    forgetCachedUser(userId); // so the new name shows up on the very next request
    return findUserById(db, userId);
}

module.exports = {
    AccountLinkError,
    upsertGoogleUser,
    findUserByEmail,
    findUserById,
    createLocalUser,
    toPublicUser,
    hasCompletedOnboarding,
    updateUserName
};
