// The vendored fixtures must validate against the vendored schemas.
//
// This is the one check that connects `contracts/` to `fixtures/`: the schema is
// the machine-readable contract, the fixtures are examples of it, and a copy of
// either that drifted from the other is a broken release. The JSON Schema subset
// used here is implemented by tools/probe/lib/jsonschema.mjs (vendored), so the
// test has no third-party dependency.

import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { validateAgainst } from '../tools/probe/lib/jsonschema.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const RESULT_SCHEMA = path.join(ROOT, 'contracts/resolve-result.schema.json');
const ERROR_SCHEMA = path.join(ROOT, 'contracts/resolve-error.schema.json');

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const jsonFiles = (dir) => fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();

const positive = jsonFiles(path.join(ROOT, 'fixtures/positive')).map((f) => ({ file: f, doc: readJson(path.join(ROOT, 'fixtures/positive', f)) }));
const negative = jsonFiles(path.join(ROOT, 'fixtures/negative')).map((f) => ({ file: f, doc: readJson(path.join(ROOT, 'fixtures/negative', f)) }));

const ERROR_CODES = [
  'INVALID_URL',
  'NOT_FOUND',
  'PRIVATE',
  'NETWORK_UNREACHABLE',
  'RATE_LIMITED',
  'EXTRACTION_FAILED',
  'URL_EXPIRED',
];

describe('contract schemas', () => {
  it('declare exactly the seven error codes from CONTRACT.md §3', () => {
    const schema = readJson(ERROR_SCHEMA);
    const item = schema.properties?.error?.properties?.code ?? schema.$defs?.error?.properties?.code;
    expect(Array.isArray(item?.enum)).toBe(true);
    expect([...item.enum].sort()).toEqual([...ERROR_CODES].sort());
  });

  it('positive fixtures are examples of the same corpus family as the run (guard against an empty set)', () => {
    expect(positive.length).toBeGreaterThanOrEqual(2);
    expect(negative.length).toBeGreaterThanOrEqual(2);
  });

  for (const { file, doc } of positive) {
    it(`fixtures/positive/${file} satisfies resolve-result/v1`, () => {
      const errors = validateAgainst(RESULT_SCHEMA, doc);
      expect(errors.map((e) => `${e.path}: ${e.message}`)).toEqual([]);
      expect(doc.ok).toBe(true);
      expect(doc.schema_version).toBe('resolve-result/v1');
    });
  }

  for (const { file, doc } of negative) {
    it(`fixtures/negative/${file} satisfies resolve-error/v1`, () => {
      const errors = validateAgainst(ERROR_SCHEMA, doc);
      expect(errors.map((e) => `${e.path}: ${e.message}`)).toEqual([]);
      expect(doc.ok).toBe(false);
      expect(doc.schema_version).toBe('resolve-error/v1');
      expect(ERROR_CODES).toContain(doc.error?.code);
    });
  }

  it('error envelopes answer "may I re-run the whole transaction?"', () => {
    // CONTRACT.md §3.3: `retryable` is about re-running the transaction, not
    // about replaying the failed request. A terminal code must say false.
    const terminal = new Set(['INVALID_URL', 'NOT_FOUND', 'PRIVATE', 'EXTRACTION_FAILED']);
    for (const { file, doc } of negative) {
      if (terminal.has(doc.error?.code)) expect(doc.error.retryable, file).toBe(false);
    }
  });
});
