// backend/lib/securityHeaders.js
//
// Standard protective HTTP headers on every response - a small stand-in for
// the `helmet` package (this project avoids extra npm dependencies).
//
// The Content-Security-Policy only allows this site's own files: the pages
// load nothing from other sites. 'unsafe-inline' is still needed because the
// pages use inline <script> blocks and onclick="..." attributes; moving those
// into .js files would let it be dropped later.

const CSP = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "frame-src 'self' blob:",
    "frame-ancestors 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'"
].join('; ');

function securityHeaders(req, res, next) {
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    // Only over HTTPS (the live site); a plain-http localhost must not be told
    // to insist on HTTPS. req.secure works behind Render's proxy because
    // server.js sets 'trust proxy'.
    if (req.secure) {
        res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    }
    res.removeHeader('X-Powered-By');
    next();
}

module.exports = { securityHeaders };
