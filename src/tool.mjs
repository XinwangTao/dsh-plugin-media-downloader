// The model-facing tool definition.
//
// Kept dependency-free (a plain JSON-Schema object, like the other Host plugins
// in this profile) so the bundle installs without a peer dependency on
// @deepseek-ai/dsh-tools. Parameter and output schemas are raw JSON Schema, the
// registry's wire-level form; the canonical value is the full structured result,
// not prose.

import { downloadOne } from './api.mjs';

export const TOOL_NAME = 'media_download';

/**
 * @typedef {object} ToolArgs
 * @property {string} url
 * @property {string|number} [quality]
 * @property {string} [outDir]
 * @property {boolean} [force]
 */

const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['url'],
  properties: {
    url: {
      type: 'string',
      description:
        'The link to fetch. A raw share-sheet paste is accepted too: the first http(s) URL inside the text is extracted (the rest is ignored), so pasting the whole Douyin/TikTok share message works. Text with no URL fails as INVALID_URL without contacting any site.',
    },
    quality: {
      description:
        "Rendition to fetch. Omit for the best measured/derived quality. Number or '<n>p' selects the contract quality (frame SHORT side, e.g. 480 for 480x676); 'audio' selects an mp3/m4a rendition. Upstream labels advertise the long side, so '676p' still matches the 480x676 asset — the result says so in selection.note.",
    },
    outDir: {
      type: 'string',
      description: 'Directory to land the file in. Defaults to <workspace>/dl; files go to <outDir>/<platform>/<id>_<quality>.<ext>.',
    },
    force: {
      type: 'boolean',
      description: 'Transfer again even when the target file already exists. Default false (an existing verified file is reused, which spends no request).',
    },
  },
};

// Deliberately loose on the nested nodes: the value's shape is documented in
// README.md, and a strict output schema here would reject honest nulls
// (file/error/resolve are null on the branch that does not apply).
const OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: true,
    required: ['ok', 'status'],
    properties: {
      ok: { type: 'boolean' },
      status: { type: 'string', enum: ['downloaded', 'reused', 'failed'] },
      source_url: { type: 'string' },
      details: {
        description: 'How the input was interpreted: input_raw (the paste, untouched), extracted_url (what was actually resolved, null when no URL was found), extraction (direct | embedded | none | replay).',
      },
      file: {},
      asset: {},
      selection: {},
      resolve: {},
      download: {},
      error: {},
      warnings: { type: 'array', items: { type: 'string' } },
    },
  },
  /**
   * @param {ToolArgs} _args
   * @param {any} value
   * @returns {Array<{type: 'text', text: string}>}
   */
  render: (_args, value) => {
    const lines = [];
    if (value.ok) {
      const measure = value.file?.measures;
      lines.push(`downloaded ${value.file?.rel_path ?? value.file?.path} (${value.file?.bytes} bytes, sha256 ${String(value.file?.sha256).slice(0, 16)}…)`);
      lines.push(
        `provider ${value.provider} · platform ${value.platform} · id ${value.id ?? 'null'} · quality ${value.quality ?? 'null'} (${value.quality_source})`,
      );
      if (measure) lines.push(`ffprobe: ${measure.video_codec ?? '-'}/${measure.container} ${measure.width}x${measure.height} ${measure.duration_s}s`);
      if (value.selection?.note) lines.push(`selection: ${value.selection.note}`);
      if (value.download?.re_resolves) lines.push(`re-resolved ${value.download.re_resolves}x before the transfer succeeded`);
      const magic = /** @type {any[]} */ (value.file?.magic ?? []);
      lines.push(`magic: ${magic.map((hit) => `${hit.name}@${hit.at}`).join(', ') || 'none'}`);
    } else {
      lines.push(`failed: ${value.error?.error?.code} (retryable=${value.error?.error?.retryable}) — ${value.error?.error?.message}`);
      const attempts = /** @type {any[]} */ (value.error?.attempts ?? []);
      lines.push(`stage: ${value.error?.failure_stage} · attempts: ${attempts.map((a) => `${a.provider}:${a.outcome}`).join(' -> ')}`);
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
};

/**
 * @param {{config?: Record<string, unknown>}} [options]
 * @returns {any}
 */
export function buildToolDefinition(options = {}) {
  const config = options.config ?? {};
  return {
    name: TOOL_NAME,
    description:
      'Resolve a public social-video link and download the media to disk in one transaction. The provider order depends on the host: x/douyin/tiktok use the site API first, any other site (YouTube, Instagram, Bilibili, …) uses local yt-dlp first. Signed media URLs are used immediately because they expire in about an hour. Returns the full ResolveResult, the landed file path, magic-number verification, and container probe data; failures return the structured ResolveError envelope (INVALID_URL / NOT_FOUND / PRIVATE / NETWORK_UNREACHABLE / RATE_LIMITED / EXTRACTION_FAILED / URL_EXPIRED) instead of throwing.',
    parameters: PARAMETERS,
    output: OUTPUT,
    /**
     * @param {ToolArgs} args
     * @param {{signal?: AbortSignal}} [exec]
     * @returns {Promise<any>}
     */
    async execute(args, exec) {
      if (exec?.signal?.aborted) {
        throw Object.assign(new Error('aborted before start'), { name: 'AbortError' });
      }
      const value = await downloadOne(
        {
          url: args.url,
          quality: args.quality,
          outDir: args.outDir,
          force: Boolean(args.force),
          config: /** @type {Record<string, any>} */ (config),
          signal: exec?.signal,
        },
        {},
      );
      if (exec?.signal?.aborted) {
        throw Object.assign(new Error('aborted during download'), { name: 'AbortError' });
      }
      return value;
    },
    // Pure projections: derived from args only, never from disk or the clock.
    /** @param {Partial<ToolArgs>} args */
    presentCall(args) {
      const target = typeof args?.outDir === 'string' && args.outDir !== '' ? args.outDir : 'dl/';
      return {
        card: 'generic',
        title: `media_download ${args?.url ?? ''}`,
        kind: 'read',
        locations: [{ path: target }],
      };
    },
    /**
     * @param {ToolArgs} _args
     * @param {any} result
     */
    presentResult(_args, result) {
      return { card: 'generic', title: `media_download ${result?.status ?? 'done'}` };
    },
  };
}
