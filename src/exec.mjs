// Child-process helper for the external providers (P2 yt-dlp, P3 native scrape
// needs no child at all). Kept separate from probe-bridge.mjs because the two
// have different contracts: the probe writes a JSON artifact to a file
// (stdio can stay closed), yt-dlp writes JSON to stdout (stdio must be piped).

import { spawn } from 'node:child_process';

const MAX_CAPTURE = 8 * 1024 * 1024;

/**
 * @typedef {object} CapturedRun
 * @property {number|null} code
 * @property {string|null} signal
 * @property {string} stdout
 * @property {string} stderr
 * @property {number} elapsedMs
 * @property {boolean} timedOut
 */

/**
 * @typedef {object} CapturedOptions
 * @property {number} [timeoutMs]
 * @property {Record<string,string>} [env]
 * @property {string} [cwd]
 */

/**
 * Run a child, capturing bounded stdout/stderr.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {CapturedOptions} [options]
 * @returns {Promise<CapturedRun>}
 */
export function runCaptured(command, args, options = {}) {
  const { timeoutMs = 120000, env = {}, cwd } = options;
  return new Promise((resolve, reject) => {
    const started = Date.now();
    /** @type {Buffer} */
    let stdout = Buffer.alloc(0);
    let stderr = '';
    let settled = false;
    let timedOut = false;

    /** @type {import('node:child_process').ChildProcessByStdio<null, import('node:stream').Readable, import('node:stream').Readable>} */
    let child;
    try {
      child = spawn(command, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...env },
        cwd,
        windowsHide: true,
      });
    } catch (error) {
      reject(Object.assign(/** @type {Error} */ (error), { code: asErrno(error) || 'SPAWN_FAILED' }));
      return;
    }

    /**
     * @param {number|null} code
     * @param {string|null} signal
     */
    const done = (code, signal) => {
      if (settled) return;
      settled = true;
      resolve({
        code,
        signal: signal ?? null,
        stdout: stdout.toString('utf8'),
        stderr,
        elapsedMs: Date.now() - started,
        timedOut,
      });
    };

    child.stdout.on('data', (chunk) => {
      if (stdout.length + chunk.length > MAX_CAPTURE) return; // bounded: shape checks, not archives
      stdout = Buffer.concat([stdout, chunk]);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 8192) stderr = stderr.slice(-8192);
    });
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(Object.assign(/** @type {Error} */ (error), { code: asErrno(error) || 'SPAWN_FAILED' }));
    });
    child.on('close', (code, signal) => done(code, signal));

    const timer = setTimeout(() => {
      timedOut = true;
      // One kill implementation, not two. This used to be an inline try/catch
      // here and a separate exported `killQuietly()` that nothing ever called —
      // so the helper was dead code and the timeout path was only ever proven by
      // stubbing `timedOut: true`. Routing through the helper makes the real
      // timer the thing a test can catch: delete the call and the child survives.
      killQuietly(child);
    }, timeoutMs);
    child.on('close', () => clearTimeout(timer));
  });
}

/**
 * errno string of a thrown spawn error, when it has one.
 *
 * @param {unknown} error
 * @returns {string|null}
 */
function asErrno(error) {
  const code = /** @type {{code?: unknown}} */ (error)?.code;
  return typeof code === 'string' ? code : null;
}

/**
 * Kill a lingering tree on Windows in one shot (best effort, never throws).
 *
 * `kill` is typed from `ChildProcess` rather than `(signal?: string)` so a real
 * child can be passed straight in — the narrower duck type rejected Node's
 * `number | Signals` overload.
 *
 * @param {{kill?: import('node:child_process').ChildProcess['kill']}|null|undefined} child
 * @returns {void}
 */
export function killQuietly(child) {
  try {
    child?.kill?.('SIGKILL');
  } catch {}
}
