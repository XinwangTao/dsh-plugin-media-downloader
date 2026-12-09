/**
 * media-downloader — one DSH tool, `media_download`, for the five-stage
 * short-video pipeline (input → resolve → transfer → land → present).
 *
 * Scope decisions worth knowing before reading the code:
 *
 * 1. This plugin owns *no* parser. `tools/probe/` is the reference
 *    implementation of contracts/CONTRACT.md, so P1 (xdown/tikvideo) is invoked
 *    as a program and its JSON is consumed verbatim. P2 (yt-dlp) and P3 (native
 *    page scrape) live in src/providers/ because the shared layer declares them
 *    unavailable on this host (CONTRACT.md §8) and therefore has no code for them.
 *
 * 2. The transaction boundary is `resolve → assertFresh → download → land`.
 *    A signed media URL lives ~3600 s; caching it is the one mistake that cannot
 *    be fixed later, so nothing here stores a URL anywhere. Only metadata
 *    (bytes/sha256/measures) is reusable, and even that is recomputed per run.
 *
 * 3. Failures are values, not exceptions: the tool returns the contract's
 *    ResolveError envelope so the model can act on `error.code` /
 *    `error.retryable` instead of parsing prose.
 *
 * @module dsh-plugin-media-downloader
 */

import { buildToolDefinition } from './src/tool.mjs';
import { downloadOne } from './src/api.mjs';

export const name = 'dsh-plugin-media-downloader';

/** The tool registry is the only service this plugin needs. */
export const inject = ['tools'];

/**
 * @param {{tools: {register: (definition: Record<string, unknown>) => unknown}}} ctx
 * @param {object} [config]
 * @returns {void}
 */
export function apply(ctx, config = {}) {
  // Registration is effect-scoped by the tools service itself (disposing this
  // fiber unregisters the tool), so no extra ctx.effect wrapper is needed —
  // wrapping a disposer that the service already owns would dispose it twice.
  ctx.tools.register(buildToolDefinition({ config: /** @type {Record<string, unknown>} */ (config ?? {}) }));
}

/** Exported for tests and for programmatic callers outside a model step. */
export { downloadOne };
