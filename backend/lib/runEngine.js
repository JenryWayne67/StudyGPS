// backend/lib/runEngine.js
//
// Runs one of the C++ programs in cpp_engine/ with `input` on stdin and
// resolves with its stdout. Asynchronous on purpose: the old execFileSync
// calls froze the whole server - every other user's requests included -
// for as long as the program ran. A timeout stops a stuck program instead
// of leaving the request hanging forever.

const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');

const ENGINE_DIR = path.join(__dirname, '../../cpp_engine');
const DEFAULT_TIMEOUT_MS = 30 * 1000;

function runEngine(name, input, { maxBuffer = 32 * 1024 * 1024, timeout = DEFAULT_TIMEOUT_MS } = {}) {
    const exePath = path.join(ENGINE_DIR, `${name}.exe`);

    if (!fs.existsSync(exePath)) {
        return Promise.reject(new Error(
            `${name}.exe not found at ${exePath} - rebuild it with: ` +
            `g++ -std=c++17 -O2 -o cpp_engine/${name}.exe cpp_engine/${name}.cpp`
        ));
    }

    return new Promise((resolve, reject) => {
        const child = execFile(exePath, [], { encoding: 'utf8', maxBuffer, timeout }, (err, stdout, stderr) => {
            if (err) {
                // Surface everything (exit code, crash, timeout, stderr) so a
                // real failure doesn't look like an empty result.
                const details = [
                    err.killed ? `timed out after ${timeout / 1000}s` : err.message,
                    stderr ? `stderr: ${String(stderr).slice(0, 500)}` : null,
                    stdout ? `stdout: ${String(stdout).slice(0, 500)}` : null
                ].filter(Boolean).join(' | ');
                return reject(new Error(`${name}.exe failed to run: ${details}`));
            }
            resolve(stdout);
        });
        // A program that exits before reading all of stdin makes the write
        // fail with EPIPE; the exit itself is reported through the callback.
        child.stdin.on('error', () => {});
        child.stdin.end(input);
    });
}

// The engines read one record per line with fields split on "|". A "|" or a
// line break inside text (a PDF heading like "Part 1 | Basics") would shift
// every field after it, and the engine silently skipped that task - so it
// never got scheduled. Text fields pass through this first.
function engineField(value) {
    return String(value == null ? '' : value).replace(/\s*[|\r\n]+\s*/g, ' ').trim();
}

module.exports = { runEngine, engineField };
