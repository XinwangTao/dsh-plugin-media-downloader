#!/usr/bin/env node
// Does the bundle actually register a tool the way DSH expects?
//
// Installation is a profile change (`plugin_manager`) and therefore out of scope
// for an autonomous worker, so this harness proves the seam instead: import the
// plugin entry, hand it a minimal `ctx` with the one service it declares in
// `inject`, and assert that exactly one definition lands in `ctx.tools.register`
// and that its `execute` runs end-to-end with the host-supplied `exec.signal`.
//
// The call here is deliberately a pre-flight failure (no URL), so the harness
// never touches the network: it proves wiring, not transfer.
//
//   node plugins/media-downloader/test/plugin-load.mjs

import assert from 'node:assert/strict';
import * as plugin from '../index.js';

assert.equal(plugin.name, 'dsh-plugin-media-downloader', 'plugin name');
assert.deepEqual(plugin.inject, ['tools'], 'the only declared service is the tool registry');
assert.equal(typeof plugin.apply, 'function', 'Host plugins export apply(ctx, config)');

const registered = [];
const ctx = {
  tools: {
    register(definition) {
      registered.push(definition);
      return () => {};
    },
  },
};

plugin.apply(ctx, { outDir: 'dl' });

assert.equal(registered.length, 1, 'exactly one tool must be registered');
const tool = registered[0];
assert.equal(tool.name, 'media_download');
assert.equal(tool.parameters.type, 'object');
assert.deepEqual(tool.parameters.required, ['url']);
assert.equal(typeof tool.execute, 'function');
assert.equal(typeof tool.output.render, 'function');

// The host supplies a required AbortSignal on every call; the tool must accept it.
const controller = new AbortController();
const value = await tool.execute({ url: 'not a url' }, { signal: controller.signal });

assert.equal(value.ok, false);
assert.equal(value.status, 'failed');
assert.equal(value.error.schema_version, 'resolve-error/v1');
assert.equal(value.error.error.code, 'INVALID_URL');
assert.equal(value.error.error.retryable, false);

const content = tool.output.render({ url: 'not a url' }, value);
assert.equal(content[0].type, 'text');
assert.match(content[0].text, /INVALID_URL/);

// A host-side cancel must surface as an abort, not as a domain failure.
const aborted = new AbortController();
aborted.abort();
await assert.rejects(() => tool.execute({ url: 'https://x.com/a/status/1' }, { signal: aborted.signal }), /abort/i);

console.log('plugin-load OK: name, inject, single registration, execute(signal), render, abort');
