// Repository anchors and the ONE rule for reaching the shared probe layer.
//
// The plugin deliberately owns no parser. `tools/probe/` is the reference
// implementation of contracts/CONTRACT.md, and this file is the only place that
// knows where it lives. Everything else asks for a module by name.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** Repository root (one level above src/). */
export const PLUGIN_DIR = path.resolve(import.meta.dirname, '..');

/**
 * First defined value wins; empty strings are treated as "not set".
 *
 * @param {...(string|undefined|null)} values
 * @returns {string|null}
 */
function pick(...values) {
  for (const value of values) if (value !== undefined && value !== null && value !== '') return value;
  return null;
}

/// This repository is self-contained: `contracts/`, `fixtures/` and
/// `tools/probe/` live next to `package.json`, i.e. at `PLUGIN_DIR`. A profile
/// install links the checkout rather than copying it (Node resolves the symlink
/// to its real path), so the same arithmetic holds after install.
///
/// `MEDIA_DL_WORKSPACE` still exists for callers that keep the contract layer
/// somewhere else (that is how this plugin was developed against a larger
/// private workspace); without it, the repository itself is the root.
export const WORKSPACE_ROOT = path.resolve(/** @type {string} */ (pick(process.env.MEDIA_DL_WORKSPACE, PLUGIN_DIR)) ?? PLUGIN_DIR);

export const PROBE_DIR = path.join(WORKSPACE_ROOT, 'tools', 'probe');
export const CONTRACTS_DIR = path.join(WORKSPACE_ROOT, 'contracts');
export const FIXTURES_DIR = path.join(WORKSPACE_ROOT, 'fixtures');
export const DEFAULT_OUT_DIR = path.join(WORKSPACE_ROOT, 'dl');

/**
 * Import one module of the shared probe layer.
 *
 * Lazy + guarded on purpose: a missing workspace must degrade into a structured
 * provider error ("probe layer missing"), never into a plugin that fails to
 * load. Consumers get PROBE_MISSING and can report it as EXTRACTION_FAILED.
 */
/**
 * @param {string} relative
 * @param {string} [probeDir]
 * @returns {Promise<any>}
 */
export async function loadProbeLib(relative, probeDir = PROBE_DIR) {
  const file = path.join(probeDir, relative);
  if (!fs.existsSync(file)) {
    const error = new Error(
      `shared probe module missing: ${file}. The plugin reuses tools/probe/ instead of re-implementing parsing; ` +
        'point MEDIA_DL_WORKSPACE at the workspace that contains contracts/, fixtures/ and tools/probe/.',
    );
    ;/** @type {Error & {code?: string}} */ (error).code = 'PROBE_MISSING';
    throw error;
  }
  return import(pathToFileURL(file).href);
}

/**
 * Workspace-relative POSIX path for anything the tool reports back.
 *
 * @param {string} absolute
 * @param {string} [root]
 * @returns {string}
 */
export function relToWorkspace(absolute, root = WORKSPACE_ROOT) {
  return path.relative(root, absolute).split(path.sep).join('/');
}
