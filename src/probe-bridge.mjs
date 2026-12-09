// P1 transport: run the shared resolver, do not re-implement it.
//
// `tools/probe/resolve.mjs` is the reference implementation of ResolveResult v1:
// provider ordering, terminal-error semantics, source_url dedupe, quality
// derivation, entity decoding, warnings. Re-typing any of that here would fork
// the contract, so the plugin shells out to it and reads the JSON artifact.
//
// Two consequences that shape this file:
//   * The child must never fail loudly into the caller: exit 0 = ResolveResult,
//     exit 2 = a well-formed ResolveError (expected business failure), exit 1 =
//     an implementation bug. We map each to its honest equivalent.
//   * Under DSH Desktop the plugin runs inside Electron's main process, where
//     `process.execPath` is the GUI executable. A child started from it needs
//     ELECTRON_RUN_AS_NODE=1 or it would launch a second window instead of node.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROBE_DIR, WORKSPACE_ROOT, loadProbeLib } from './paths.mjs';

/** How to start a JS file with the runtime we are already inside. */
export function nodeInvocation() {
  const override = process.env.MEDIA_DL_NODE;
  if (override) return { command: override, env: {}, via: 'MEDIA_DL_NODE' };
  if (process.versions.electron) {
    return { command: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' }, via: 'electron-as-node' };
  }
  return { command: process.execPath, env: {}, via: 'node' };
}

/** Cap on collected stderr: enough for a stack, small enough to always embed. */
const STDERR_LIMIT = 4096;

/**
 * Run one child process to completion.
 *
 * stdio: 'ignore' on stdout because the child writes its JSON to a file (that
 * is also what keeps this working under a sandbox that forbids piped stdio).
 * stderr is piped for diagnostics and silently falls back to 'ignore' when the
 * platform refuses the pipe.
 */
/**
 * @typedef {object} ProcessRun
 * @property {number|null} code
 * @property {string|null} signal
 * @property {string} stderr
 * @property {number} elapsedMs
 */

/**
 * Run one child process to completion.
 *
 * stdio: 'ignore' on stdout because the child writes its JSON to a file (that
 * is also what keeps this working under a sandbox that forbids piped stdio).
 * stderr is piped for diagnostics and silently falls back to 'ignore' when the
 * platform refuses the pipe.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{timeoutMs?: number, env?: Record<string,string>}} [options]
 * @returns {Promise<ProcessRun>}
 */
function runProcess(command, args, options = {}) {
  const { timeoutMs = 120000, env = {} } = options;
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let stderr = '';
    let settled = false;
    /** @type {import('node:child_process').ChildProcessByStdio<null, null, import('node:stream').Readable>|undefined} */
    let child;

    /** @param {{code: number|null, signal: string|null, stderr: string}} value */
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve({ ...value, elapsedMs: Date.now() - started });
    };

    /** @param {Array<'ignore'|'pipe'>} stdio */
    const startWith = (stdio) => {
      try {
        child = /** @type {any} */ (spawn(command, args, { stdio, env: { ...process.env, ...env }, windowsHide: true }));
        return true;
      } catch (error) {
        if (/** @type {{code?: string}} */ (error)?.code === 'EPERM') return false;
        throw error;
      }
    };

    if (!startWith(['ignore', 'ignore', 'pipe'])) {
      if (!startWith(['ignore', 'ignore', 'ignore'])) {
        reject(Object.assign(new Error(`cannot spawn ${command}`), { code: 'SPAWN_DENIED' }));
        return;
      }
    }
    const handle = /** @type {import('node:child_process').ChildProcessByStdio<any, any, any>} */ (child);

    if (handle.stderr) {
      handle.stderr.on('data', (/** @type {Buffer} */ chunk) => {
        stderr += chunk.toString('utf8');
        if (stderr.length > STDERR_LIMIT) stderr = stderr.slice(-STDERR_LIMIT);
      });
      handle.stderr.on('error', () => {});
    }

    const timer = setTimeout(() => {
      try {
        handle.kill('SIGKILL');
      } catch {}
      finish({ code: null, signal: 'TIMEOUT', stderr });
    }, timeoutMs);

    handle.on('error', (/** @type {Error & {code?: string}} */ error) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(Object.assign(error, { code: error.code || 'SPAWN_FAILED' }));
    });
    handle.on('close', (/** @type {number|null} */ code, /** @type {string|null} */ signal) => {
      clearTimeout(timer);
      finish({ code, signal: signal ?? null, stderr });
    });
  });
}

/**
 * @typedef {object} ProbeOutcome
 * @property {boolean} ok
 * @property {any|null} result
 * @property {any|null} error
 * @property {number|null} exitCode
 * @property {number} elapsedMs
 * @property {string} stderr
 * @property {string} probe
 * @property {{code: string, message: string}} [failure]
 */

/**
 * Resolve one link through the shared chain.
 *
 * @param {object} options
 * @param {string} [options.url]         live link (mutually exclusive with replayFile)
 * @param {string} [options.replayFile]  snapshot/fixture path — 0 network requests
 * @param {string} [options.probeDir]    defaults to <workspace>/tools/probe
 * @param {number} [options.timeoutMs]
 * @param {boolean} [options.persistSnapshots]
 * @returns {Promise<ProbeOutcome>}
 */
export async function runProbeResolve(options = {}) {
  const { url, replayFile, probeDir = PROBE_DIR, timeoutMs = 120000, persistSnapshots = true } = options;
  const script = path.join(probeDir, 'resolve.mjs');
  if (!fs.existsSync(script)) {
    throw Object.assign(new Error(`reference resolver missing: ${script}`), { code: 'PROBE_MISSING' });
  }
  if (!url && !replayFile) throw Object.assign(new Error('runProbeResolve needs url or replayFile'), { code: 'BAD_INPUT' });

  const outFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'media-dl-resolve-')), 'resolve.json');
  /** @type {string[]} */
  const args = replayFile ? [script, '--replay', replayFile, '--out', outFile] : [script, /** @type {string} */ (url), '--out', outFile];
  if (!persistSnapshots) args.push('--no-snapshot');

  const { command, env, via } = nodeInvocation();
  // The artifact is the only thing we need from the temp directory; it stays
  // readable for the report and the OS reaps the rest.
  const run = await runProcess(command, args, { timeoutMs, env });

  let payload = null;
  try {
    payload = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      result: null,
      error: null,
      exitCode: run.code,
      elapsedMs: run.elapsedMs,
      stderr: run.stderr,
      probe: via,
      failure: {
        code: run.signal === 'TIMEOUT' ? 'NETWORK_UNREACHABLE' : 'EXTRACTION_FAILED',
        message:
          run.signal === 'TIMEOUT'
            ? `reference resolver timed out after ${timeoutMs} ms`
            : `reference resolver produced no JSON (exit ${String(run.code)}, signal ${String(run.signal)}); ${String(/** @type {Error} */ (error).message)}`,
      },
    };
  }

  if (payload && payload.ok === true) {
    return { ok: true, result: payload, error: null, exitCode: run.code, elapsedMs: run.elapsedMs, stderr: run.stderr, probe: via };
  }
  return { ok: false, result: null, error: payload, exitCode: run.code, elapsedMs: run.elapsedMs, stderr: run.stderr, probe: via };
}

/**
 * `assertFresh()` is the executable form of CONTRACT.md §4.3, so the download
 * engine borrows it instead of re-deriving expiry from the timestamps.
 *
 * @param {import('./types.mjs').ResolveResult} result
 * @param {number} [nowMs]
 * @returns {Promise<{ok: boolean, code?: string, message?: string}>}
 */
export async function probeAssertFresh(result, nowMs = Date.now()) {
  const { assertFresh } = await loadProbeLib('resolve.mjs');
  return assertFresh(result, nowMs);
}

/**
 * Contract error envelope, built by the shared implementation.
 *
 * @param {object} args
 * @returns {Promise<import('./types.mjs').ResolveErrorEnvelope>}
 */
export async function probeBuildError(args) {
  const { buildError } = await loadProbeLib('lib/errors.mjs');
  return buildError(args);
}

/** Terminal-code set and the retryable matrix, again from the shared module. */
export async function probeErrorRules() {
  return loadProbeLib('lib/errors.mjs');
}

export { WORKSPACE_ROOT };
