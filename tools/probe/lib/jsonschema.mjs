// Minimal JSON Schema (2020-12 subset) validator + contract invariants.
//
// Deliberately dependency-free: the Android/Kotlin implementation must be able
// to run the same fixture suite against its own types, and adding ajv to one
// side only would make the two implementations disagree about what "valid"
// means. The subset implemented is exactly what contracts/*.schema.json use.

import fs from 'node:fs';
import path from 'node:path';

const cache = new Map();

function loadDoc(file) {
  const abs = path.resolve(file);
  if (!cache.has(abs)) cache.set(abs, JSON.parse(fs.readFileSync(abs, 'utf8')));
  return cache.get(abs);
}

function pointer(doc, ptr) {
  if (!ptr || ptr === '/') return doc;
  const parts = ptr.replace(/^#?\/?/, '').split('/').filter(Boolean);
  let cur = doc;
  for (const raw of parts) {
    const key = decodeURIComponent(raw).replace(/~1/g, '/').replace(/~0/g, '~');
    if (cur == null || !(key in cur)) throw new Error(`unresolvable $ref pointer: ${ptr}`);
    cur = cur[key];
  }
  return cur;
}

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (Number.isInteger(v)) return 'integer';
  if (typeof v === 'number') return 'number';
  return typeof v;
}

function typeMatches(v, t) {
  const actual = typeOf(v);
  if (t === 'number') return actual === 'number' || actual === 'integer';
  if (t === 'integer') return actual === 'integer';
  return actual === t;
}

function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  return `{${Object.keys(v)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`)
    .join(',')}}`;
}

/**
 * @param {object} schema  schema node
 * @param {*} data         instance
 * @param {object} ctx     {file, root, path, errors}
 */
export function validateNode(schema, data, ctx) {
  if (schema === true || schema == null) return;
  if (schema === false) {
    ctx.errors.push({ path: ctx.path, message: 'schema is false' });
    return;
  }
  if (schema.$ref) {
    const [filePart, ptr] = schema.$ref.split('#');
    const file = filePart ? path.resolve(path.dirname(ctx.file), filePart) : ctx.file;
    const root = filePart ? loadDoc(file) : ctx.root;
    let target;
    try {
      target = pointer(root, '#' + (ptr || ''));
    } catch (err) {
      ctx.errors.push({ path: ctx.path, message: err.message });
      return;
    }
    return validateNode(target, data, { ...ctx, file: filePart ? file : ctx.file, root: filePart ? root : ctx.root });
  }

  if ('const' in schema && canonical(data) !== canonical(schema.const)) {
    ctx.errors.push({ path: ctx.path, message: `expected const ${JSON.stringify(schema.const)}, got ${JSON.stringify(data)}` });
  }
  if (schema.enum && !schema.enum.some((e) => canonical(e) === canonical(data))) {
    ctx.errors.push({ path: ctx.path, message: `not in enum: ${JSON.stringify(data)}` });
  }
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(data, t))) {
      ctx.errors.push({ path: ctx.path, message: `type mismatch: expected ${types.join('|')}, got ${typeOf(data)}` });
      return; // further keywords would be noise
    }
  }

  if (typeof data === 'string') {
    if (schema.minLength != null && data.length < schema.minLength) {
      ctx.errors.push({ path: ctx.path, message: `string shorter than ${schema.minLength}` });
    }
    if (schema.maxLength != null && data.length > schema.maxLength) {
      ctx.errors.push({ path: ctx.path, message: `string longer than ${schema.maxLength} (${data.length})` });
    }
    if (schema.pattern) {
      let re;
      try {
        re = new RegExp(schema.pattern);
      } catch (err) {
        ctx.errors.push({ path: ctx.path, message: `bad schema pattern: ${err.message}` });
        re = null;
      }
      if (re && !re.test(data)) ctx.errors.push({ path: ctx.path, message: `pattern mismatch ${schema.pattern}: ${JSON.stringify(data.slice(0, 80))}` });
    }
  }

  if (typeof data === 'number') {
    if (schema.minimum != null && data < schema.minimum) ctx.errors.push({ path: ctx.path, message: `below minimum ${schema.minimum}` });
    if (schema.maximum != null && data > schema.maximum) ctx.errors.push({ path: ctx.path, message: `above maximum ${schema.maximum}` });
    if (schema.exclusiveMinimum != null && data <= schema.exclusiveMinimum) ctx.errors.push({ path: ctx.path, message: `not > ${schema.exclusiveMinimum}` });
    if (schema.exclusiveMaximum != null && data >= schema.exclusiveMaximum) ctx.errors.push({ path: ctx.path, message: `not < ${schema.exclusiveMaximum}` });
  }

  if (Array.isArray(data)) {
    if (schema.minItems != null && data.length < schema.minItems) ctx.errors.push({ path: ctx.path, message: `fewer than ${schema.minItems} items` });
    if (schema.maxItems != null && data.length > schema.maxItems) ctx.errors.push({ path: ctx.path, message: `more than ${schema.maxItems} items` });
    if (schema.uniqueItems) {
      const seen = new Set();
      data.forEach((v, i) => {
        const c = canonical(v);
        if (seen.has(c)) ctx.errors.push({ path: `${ctx.path}[${i}]`, message: 'duplicate item (uniqueItems)' });
        seen.add(c);
      });
    }
    if (schema.items) data.forEach((v, i) => validateNode(schema.items, v, { ...ctx, path: `${ctx.path}[${i}]` }));
  }

  if (data && typeof data === 'object' && !Array.isArray(data)) {
    for (const req of schema.required || []) {
      if (!(req in data)) ctx.errors.push({ path: ctx.path, message: `missing required property "${req}"` });
    }
    if (schema.propertyNames) {
      for (const k of Object.keys(data)) validateNode(schema.propertyNames, k, { ...ctx, path: `${ctx.path}{key}` });
    }
    for (const [k, sub] of Object.entries(schema.properties || {})) {
      if (k in data) validateNode(sub, data[k], { ...ctx, path: ctx.path ? `${ctx.path}.${k}` : k });
    }
    if (schema.additionalProperties !== undefined) {
      const known = new Set(Object.keys(schema.properties || {}));
      for (const k of Object.keys(data)) {
        if (known.has(k)) continue;
        if (schema.additionalProperties === false) {
          ctx.errors.push({ path: ctx.path, message: `unexpected property "${k}"` });
        } else if (typeof schema.additionalProperties === 'object') {
          validateNode(schema.additionalProperties, data[k], { ...ctx, path: ctx.path ? `${ctx.path}.${k}` : k });
        }
      }
    }
  }

  if (schema.allOf) for (const s of schema.allOf) validateNode(s, data, ctx);
  if (schema.anyOf) {
    const results = schema.anyOf.map((s) => {
      const errs = [];
      validateNode(s, data, { ...ctx, errors: errs });
      return errs;
    });
    if (!results.some((e) => e.length === 0)) {
      ctx.errors.push({ path: ctx.path, message: `no anyOf branch matched (${results.map((e) => e.length).join('/')} errors)` });
    }
  }
  if (schema.oneOf) {
    const results = schema.oneOf.map((s) => {
      const errs = [];
      validateNode(s, data, { ...ctx, errors: errs });
      return errs;
    });
    const passing = results.filter((e) => e.length === 0).length;
    if (passing !== 1) ctx.errors.push({ path: ctx.path, message: `oneOf matched ${passing} branches (need exactly 1)` });
  }
  if (schema.not) {
    const errs = [];
    validateNode(schema.not, data, { ...ctx, errors: errs });
    if (errs.length === 0) ctx.errors.push({ path: ctx.path, message: 'matched forbidden "not" schema' });
  }
}

export function validateAgainst(schemaFile, data) {
  const file = path.resolve(schemaFile);
  const root = loadDoc(file);
  const errors = [];
  validateNode(root, data, { file, root, path: '', errors });
  return errors;
}
