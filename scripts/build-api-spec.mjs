// Builds the OpenAPI document shown on Admin > API explorer (/admin/api-docs) from the BACKEND SOURCE, so the frontend can show every endpoint
// without the API serving its own docs (DOCS_ENABLED is off in production) and without shipping the route table in a public bundle.
//
//   npm run api-spec              rewrites lib/server/apiSpec.json (commit it; the web Docker build cannot see backend/)
//   tests/apiSpec.test.mjs        fails when that file no longer matches the backend routes
//
// What it reads per route (`app.get|post|put|patch|delete('<path>', ...)` in backend/src):
//   auth          the preHandler guard: requireSeller / requirePlatformAdmin / requireFinanceAdmin / none (public)
//   parameters    path params from ':name'; query params and the JSON body from the zod schema the handler parses
//                 (`<schema>.parse(request.query|body)`, inline or a named const, in that file or imported), converted to JSON Schema
//   headers       Idempotency-Key when the handler reads it
//   responses     the success code (201 / 202 / 204 when the handler sets it) and every `reply.code(4xx|5xx).send({ error: 'CODE' })`
//                 and `statusCode: 4xx` the handler raises, with the error codes found
//   summary       the comment right above the route, else "METHOD /path"; the source file:line is always shown
// Anything the converter cannot read is shown as a free-form value and flagged, never guessed.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_WEIGHT_G, QUOTE_MAX_G } from '../backend/src/shared/orderValues.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const OUTPUT = join(ROOT, 'lib', 'server', 'apiSpec.json');
const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

// ---------- source helpers ----------
function tsFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return tsFiles(p);
    return e.name.endsWith('.ts') && !e.name.endsWith('.d.ts') ? [p] : [];
  });
}
const lineOf = (src, index) => src.slice(0, index).split('\n').length;

/** Index just past the bracket that closes the one at `open` (handles strings, template literals, regex literals and comments). */
let unclosed = false; // set by matchClose when the text ended before the bracket closed
function matchClose(src, open) {
  unclosed = false;
  const pairs = { '(': ')', '[': ']', '{': '}' };
  const stack = [pairs[src[open]]];
  let i = open + 1;
  let prev = src[open];
  while (i < src.length && stack.length) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) return src.length; continue; }
    if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2) + 2; continue; }
    if (c === '"' || c === "'" || c === '`') { i = skipString(src, i); prev = c; continue; }
    if (c === '/' && /[(,=:[!&|?{};]/.test(prev)) { i = skipRegex(src, i); prev = '/'; continue; }
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === stack[stack.length - 1]) stack.pop();
    if (!/\s/.test(c)) prev = c;
    i++;
  }
  if (stack.length) unclosed = true;
  return i;
}
function skipString(src, i) {
  const q = src[i]; i++;
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue; }
    if (q === '`' && src[i] === '$' && src[i + 1] === '{') { i = matchClose(src, i + 1); continue; }
    if (src[i] === q) return i + 1;
    i++;
  }
  return i;
}
function skipRegex(src, i) {
  i++; let cls = false;
  while (i < src.length && src[i] !== '\n') {
    const c = src[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '[') cls = true; else if (c === ']') cls = false;
    else if (c === '/' && !cls) { i++; while (/[a-z]/i.test(src[i] ?? '')) i++; return i; }
    i++;
  }
  return i;
}

// ---------- zod -> JSON Schema ----------
/** A tiny reader over one zod expression. Unknown constructs become { } with x-unparsed, never a wrong type. */
class ZodReader {
  constructor(src, resolve, depth = 0) { this.s = src; this.i = 0; this.resolve = resolve; this.depth = depth; }
  ws() { for (;;) { while (/\s/.test(this.s[this.i] ?? '')) this.i++; if (this.s.startsWith('//', this.i)) { const n = this.s.indexOf('\n', this.i); this.i = n < 0 ? this.s.length : n; continue; } if (this.s.startsWith('/*', this.i)) { this.i = this.s.indexOf('*/', this.i) + 2; continue; } return; } }
  peek(t) { this.ws(); return this.s.startsWith(t, this.i); }
  eat(t) { if (this.peek(t)) { this.i += t.length; return true; } return false; }
  ident() { this.ws(); const m = /^[A-Za-z_$][\w$]*/.exec(this.s.slice(this.i)); if (!m) return null; this.i += m[0].length; return m[0]; }
  /** Raw text of a balanced argument list starting at '(' (returns the inside). */
  args() { this.ws(); if (this.s[this.i] !== '(') return ''; const end = matchClose(this.s, this.i); if (unclosed) throw new Error('unclosed'); const inner = this.s.slice(this.i + 1, end - 1); this.i = end; return inner; }
  literal(text) {
    const t = text.trim();
    if (/^-?\d+(\.\d+)?(e\d+)?$/i.test(t.replace(/_/g, ''))) return Number(t.replace(/_/g, ''));
    if (/^(['"]).*\1$/s.test(t)) return t.slice(1, -1);
    if (t === 'true' || t === 'false') return t === 'true';
    if (t === 'null') return null;
    if (/^\[.*\]$/s.test(t)) { const parts = splitTop(t.slice(1, -1)); const vals = parts.map((p) => this.literal(p)); return vals.every((v) => v !== undefined) ? vals : undefined; }
    if (/^\{\s*\}$/.test(t)) return {};
    return undefined;
  }

  expr() {
    this.ws();
    let schema;
    if (this.peek('z.')) { this.i += 2; schema = this.zodCall(); }
    else {
      const name = this.ident();
      if (!name) { return this.unknown(); }
      if (this.peek('[')) {
        // SCHEMAS[key]: an object of schemas picked at run time -> one of them, each titled with its key
        const close = matchClose(this.s, this.i); this.i = close;
        const map = this.resolve(name, this.depth, 'object');
        schema = map && Object.keys(map).length ? { oneOf: Object.entries(map).map(([k, v]) => ({ title: k, ...v })) } : { 'x-unparsed': `${name}[...]` };
      } else schema = this.resolve(name, this.depth);
    }
    // chained modifiers
    for (;;) {
      if (!this.peek('.')) break;
      const save = this.i; this.i++;
      const m = this.ident();
      if (!m || !this.peek('(')) { this.i = save; break; }
      const raw = this.args();
      schema = this.modify(schema, m, raw);
    }
    return schema;
  }
  unknown() { const start = this.i; while (this.i < this.s.length && !/[,)}\]]/.test(this.s[this.i])) { if ('([{'.includes(this.s[this.i])) this.i = matchClose(this.s, this.i); else this.i++; } return { 'x-unparsed': this.s.slice(start, this.i).trim().slice(0, 120) }; }

  zodCall() {
    let name = this.ident();
    if (name === 'coerce') { this.eat('.'); name = this.ident(); }
    const raw = this.args();
    const sub = (text) => new ZodReader(text, this.resolve, this.depth).expr();
    switch (name) {
      case 'string': return { type: 'string' };
      case 'number': return { type: 'number' };
      case 'bigint': return { type: 'integer' };
      case 'boolean': return { type: 'boolean' };
      case 'date': return { type: 'string', format: 'date-time' };
      case 'any': case 'unknown': return {};
      case 'null': return { type: 'string', nullable: true, enum: [null] };
      case 'literal': { const v = this.literal(raw); return v === undefined ? {} : { type: typeof v === 'number' ? 'number' : typeof v === 'boolean' ? 'boolean' : 'string', enum: [v] }; }
      case 'enum': {
        const v = this.literal(raw); if (Array.isArray(v)) return { type: 'string', enum: v };
        const named = /^\s*([A-Za-z_$][\w$]*)\s*(?:as\s[^)]*)?$/.exec(raw);
        const r = named ? this.resolve(named[1], this.depth, true) : null;
        if (Array.isArray(r)) return { type: 'string', enum: r };
        // a list built at run time (for example the aggregator plugin ids): a string, with the list named
        return { type: 'string', description: `One of ${named ? `\`${named[1]}\`` : 'a list'} (built when the API starts).` };
      }
      case 'nativeEnum': return { type: 'string', 'x-unparsed': `z.nativeEnum(${raw.trim()})` };
      case 'array': { const [item, ...rest] = splitTop(raw); const s = { type: 'array', items: item ? sub(item) : {} }; void rest; return s; }
      case 'object': case 'strictObject': case 'looseObject': return this.objectLiteral(raw);
      case 'record': { const parts = splitTop(raw); return { type: 'object', additionalProperties: parts.length ? sub(parts[parts.length - 1]) : {} }; }
      case 'union': { const v = raw.trim(); if (v.startsWith('[')) return { oneOf: splitTop(v.slice(1, -1)).map(sub) }; return {}; }
      case 'discriminatedUnion': { const parts = splitTop(raw); const list = parts[1]?.trim(); return list?.startsWith('[') ? { oneOf: splitTop(list.slice(1, -1)).map(sub) } : {}; }
      case 'tuple': { const v = raw.trim(); const items = v.startsWith('[') ? splitTop(v.slice(1, -1)).map(sub) : []; return { type: 'array', items: items[0] ?? {}, minItems: items.length, maxItems: items.length }; }
      case 'preprocess': { const parts = splitTop(raw); return parts[1] ? sub(parts[1]) : {}; }
      case 'lazy': return { 'x-unparsed': 'z.lazy(...)' };
      case 'instanceof': return { type: 'string', format: 'binary' };
      default: return { 'x-unparsed': `z.${name}(${raw.trim().slice(0, 60)})` };
    }
  }
  objectLiteral(raw) {
    const body = raw.trim();
    if (!body.startsWith('{')) {
      // z.object(shape) where shape is a plain object of zod fields defined elsewhere: read its fields
      if (/^[A-Za-z_$][\w$]*$/.test(body)) {
        const fields = this.resolve(body, this.depth, 'object');
        if (fields && Object.keys(fields).length) {
          const props = {}; const required = [];
          for (const [k, v] of Object.entries(fields)) { const { 'x-optional': opt, ...clean } = v; props[k] = clean; if (!opt) required.push(k); }
          return { type: 'object', properties: props, ...(required.length ? { required } : {}) };
        }
      }
      const r = body ? new ZodReader(body, this.resolve, this.depth).expr() : {};
      return r.type === 'object' ? r : { type: 'object' };
    }
    const props = {}; const required = [];
    for (const entry of splitTop(body.slice(1, -1))) {
      const e = stripComments(entry); if (!e) continue;
      if (e.startsWith('...')) { const spread = new ZodReader(e.slice(3), this.resolve, this.depth).expr(); Object.assign(props, spread.properties ?? {}); required.push(...(spread.required ?? [])); continue; }
      const m = /^(?:(['"])(.+?)\1|([A-Za-z_$][\w$]*))\s*:\s*([\s\S]*)$/.exec(e);
      if (!m) continue;
      const key = m[2] ?? m[3];
      const val = new ZodReader(m[4], this.resolve, this.depth).expr();
      const { 'x-optional': opt, ...clean } = val;
      props[key] = clean;
      if (!opt) required.push(key);
    }
    return { type: 'object', properties: props, ...(required.length ? { required } : {}) };
  }
  modify(s, m, raw) {
    const arg = (raw.split(',')[0] ?? '').trim();
    const num = arg === 'MAX_WEIGHT_G' ? MAX_WEIGHT_G : arg === 'QUOTE_MAX_G' ? QUOTE_MAX_G : this.literal(arg);
    const isArr = s.type === 'array'; const isStr = s.type === 'string'; const isNum = s.type === 'number' || s.type === 'integer';
    const sub = (text) => new ZodReader(text, this.resolve, this.depth).expr();
    switch (m) {
      case 'optional': case 'nullish': return { ...s, 'x-optional': true, ...(m === 'nullish' ? { nullable: true } : {}) };
      case 'nullable': return { ...s, nullable: true };
      case 'default': { const v = this.literal(raw); return { ...s, 'x-optional': true, ...(v !== undefined ? { default: v } : {}) }; }
      case 'catch': return { ...s, 'x-optional': true };
      case 'min': case 'gte': return typeof num !== 'number' ? s : isArr ? { ...s, minItems: num } : isStr ? { ...s, minLength: num } : { ...s, minimum: num };
      case 'max': case 'lte': return typeof num !== 'number' ? s : isArr ? { ...s, maxItems: num } : isStr ? { ...s, maxLength: num } : { ...s, maximum: num };
      case 'gt': return typeof num === 'number' ? { ...s, minimum: num, exclusiveMinimum: true } : s;
      case 'lt': return typeof num === 'number' ? { ...s, maximum: num, exclusiveMaximum: true } : s;
      case 'length': return typeof num !== 'number' ? s : isArr ? { ...s, minItems: num, maxItems: num } : { ...s, minLength: num, maxLength: num };
      case 'nonempty': return isArr ? { ...s, minItems: 1 } : { ...s, minLength: 1 };
      case 'positive': return { ...s, minimum: 0, exclusiveMinimum: true };
      case 'nonnegative': return { ...s, minimum: 0 };
      case 'int': return { ...s, type: 'integer' };
      case 'email': case 'uuid': case 'url': case 'datetime': case 'date': case 'time': case 'ip': return isStr ? { ...s, format: m === 'datetime' ? 'date-time' : m === 'url' ? 'uri' : m } : s;
      case 'regex': { const r = /^\s*\/(.+)\/[a-z]*\s*(,|$)/s.exec(raw); return r ? { ...s, pattern: r[1] } : s; }
      case 'startsWith': { const v = this.literal(raw.split(',')[0]); return typeof v === 'string' ? { ...s, pattern: `^${v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` } : s; }
      case 'describe': { const v = this.literal(raw); return typeof v === 'string' ? { ...s, description: v } : s; }
      case 'array': return { type: 'array', items: s };
      case 'or': return { oneOf: [s, sub(raw)] };
      case 'extend': case 'merge': case 'safeExtend': { const ext = m === 'merge' ? sub(raw) : this.objectLiteral(raw); return { ...s, type: 'object', properties: { ...(s.properties ?? {}), ...(ext.properties ?? {}) }, required: [...new Set([...(s.required ?? []).filter((k) => !(ext.properties && k in ext.properties && !(ext.required ?? []).includes(k))), ...(ext.required ?? [])])] }; }
      case 'partial': { const { required: _r, ...rest } = s; void _r; return rest; }
      case 'required': return s.properties ? { ...s, required: Object.keys(s.properties) } : s;
      case 'pick': case 'omit': {
        const keys = [...raw.matchAll(/([A-Za-z_$][\w$]*)\s*:\s*true/g)].map((x) => x[1]);
        if (!s.properties) return s;
        const keep = Object.keys(s.properties).filter((k) => (m === 'pick' ? keys.includes(k) : !keys.includes(k)));
        return { ...s, properties: Object.fromEntries(keep.map((k) => [k, s.properties[k]])), required: (s.required ?? []).filter((k) => keep.includes(k)) };
      }
      case 'refine': case 'superRefine': case 'check': return { ...s, 'x-checks': true };
      case 'transform': case 'pipe': case 'brand': case 'readonly': case 'trim': case 'toLowerCase': case 'toUpperCase': case 'finite': case 'safe': case 'strict': case 'passthrough': case 'strip': return s;
      default: return s;
    }
  }
}

/** An entry without the comments in front of it. */
function stripComments(text) {
  let t = text.trim();
  for (;;) {
    if (t.startsWith('//')) { const n = t.indexOf('\n'); t = n < 0 ? '' : t.slice(n + 1).trim(); }
    else if (t.startsWith('/*')) t = t.slice(t.indexOf('*/') + 2).trim();
    else return t;
  }
}

/** Splits a comma-separated list at depth 0. */
function splitTop(text) {
  const out = []; let depth = 0; let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"' || c === "'" || c === '`') { i = skipString(text, i) - 1; continue; }
    if (c === '/' && text[i + 1] === '/') { const n = text.indexOf('\n', i); i = n < 0 ? text.length : n; continue; }
    if (c === '/' && /[(,=:[]\s*$/.test(text.slice(0, i))) { i = skipRegex(text, i) - 1; continue; }
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 0) { out.push(text.slice(start, i)); start = i + 1; }
  }
  const last = text.slice(start); if (last.trim()) out.push(last);
  return out.map((s) => s.trim()).filter(Boolean);
}

// ---------- route extraction ----------
const ROUTE_RE = /\bapp\.(get|post|put|patch|delete)\(\s*(['"`])([^'"`$]+)\2\s*,/g;
const AUTH_TEXT = {
  public: 'Public: no session needed.',
  seller: 'Needs a **seller** session (`POST /v1/auth/login`). An admin session gets 401 here: use *View as seller* on a seller profile to test these.',
  admin: 'Needs a **platform admin** session (you are signed in as one on this page).',
};
// Admin roles (platform_admins.role) and what the role guards in backend/src/lib/adminAuth.ts allow.
const ALL_ROLES = ['super_admin', 'operations_admin', 'finance_admin', 'support_admin', 'analyst'];
const ROLE_GUARDS = {
  requireCommercialAdmin: ['super_admin', 'operations_admin'],
  requireAccountAdmin: ['super_admin', 'operations_admin', 'finance_admin'],
  requireFinanceAdmin: ['super_admin', 'finance_admin'],
};

export function buildSpec(backendDir = join(ROOT, 'backend')) {
  const srcDir = join(backendDir, 'src');
  const files = tsFiles(srcDir).filter((f) => !f.endsWith(join('lib', 'openapi.ts')));
  const sources = new Map(files.map((f) => [f, readFileSync(f, 'utf8')]));

  // const NAME = <expr>  (top level or exported), per file; used to resolve named schemas and enum lists
  const defs = new Map();
  for (const [file, src] of sources) {
    const map = new Map();
    for (const m of src.matchAll(/(?:^|\n)\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*/g)) {
      let end = m.index + m[0].length; let depth = 0;
      for (; end < src.length; end++) {
        const c = src[end];
        if (c === '"' || c === "'" || c === '`') { end = skipString(src, end) - 1; continue; }
        if ('([{'.includes(c)) { end = matchClose(src, end) - 1; continue; }
        if (c === ';' || (c === '\n' && depth === 0 && /^\s*(?:const|let|export|function|async|type|interface|\/\/|import)\b/.test(src.slice(end + 1)))) break;
      }
      const text = src.slice(m.index + m[0].length, end).trim().replace(/\s+as\s+const\s*$/, '');
      const zodLike = (t) => /^(z\.|\{|\[|['"`]|[A-Za-z_$][\w$]*\s*\.\s*(extend|merge|pick|omit|partial|refine|superRefine|transform)\b)/.test(t);
      // a name declared twice in a file (a schema and a local variable): keep the schema-looking one
      if (!map.has(m[1]) || (!zodLike(map.get(m[1])) && zodLike(text))) map.set(m[1], text);
    }
    defs.set(file, map);
  }
  const pluginIds = [...sources].filter(([f]) => /couriers[\\/]aggregators[\\/][^\\/]+[\\/]index\.ts$/.test(f))
    .map(([, src]) => /^\s*id:\s*'([a-z0-9_-]+)'/m.exec(src)?.[1]).filter(Boolean).sort();
  const exported = new Map();
  for (const [file, map] of defs) for (const [name] of map) if (new RegExp(`export\\s+const\\s+${name}\\b`).test(sources.get(file))) exported.set(name, file);

  const resolverFor = (file) => {
    const resolve = (name, depth, wantList = false) => {
      if (depth > 8) return { 'x-unparsed': name };
      const own = defs.get(file)?.get(name);
      const where = own !== undefined ? file : exported.get(name);
      const text = own ?? (where ? defs.get(where).get(name) : undefined);
      if (text === undefined) return wantList ? null : { 'x-unparsed': name };
      if (wantList === 'object') {
        const t = text.trim(); if (!t.startsWith('{')) return null;
        const out = {};
        for (const raw of splitTop(t.slice(1, -1))) {
          const e = stripComments(raw);
          const mm = /^(?:(['"])(.+?)\1|([A-Za-z_$][\w$]*))\s*:\s*([\s\S]*)$/.exec(e);
          if (mm) out[mm[2] ?? mm[3]] = new ZodReader(mm[4], resolverFor(where), depth + 1).expr();
          else if (/^[A-Za-z_$][\w$]*$/.test(e)) out[e] = resolverFor(where)(e, depth + 1); // shorthand { business, identity }
        }
        return out;
      }
      if (wantList) {
        const t = text.trim();
        // an alias of another list (AGGREGATORS = AGGREGATOR_IDS)
        if (/^[A-Za-z_$][\w$]*$/.test(t)) return resolverFor(where)(t, depth + 1, true);
        // the aggregator plugin ids (PLUGINS.map((p) => p.id)): read from couriers/aggregators/<id>/index.ts, as the API does at start-up
        if (/^PLUGINS\.map\(\s*\(?\s*\w+\s*\)?\s*=>\s*\w+\.id\s*\)/.test(t)) return pluginIds;
        const v = new ZodReader('', resolve).literal(t); return Array.isArray(v) ? v : null;
      }
      return new ZodReader(text, resolverFor(where), depth + 1).expr();
    };
    return resolve;
  };

  const routes = [];
  for (const [file, src] of sources) {
    const found = [...src.matchAll(ROUTE_RE)];
    found.forEach((m, k) => {
      const method = m[1]; const path = m[3];
      const open = src.indexOf('(', m.index + 4);
      const end = matchClose(src, open);
      const region = src.slice(m.index, end);
      const head = region.slice(0, 500);
      const guard = /preHandler\s*:\s*\[?([^\]\n,]+(?:,\s*[A-Za-z]+)*)\]?/.exec(head)?.[1] ?? '';
      // A guard counts when it is in the preHandler list or awaited inside the handler.
      const uses = (fn) => guard.includes(fn) || region.includes(`${fn}(`);
      const isAdmin = uses('requirePlatformAdmin') || Object.keys(ROLE_GUARDS).some(uses);
      const auth = isAdmin ? 'admin' : uses('requireSeller') || uses('sellerOrRedirect') ? 'seller' : 'public';
      // The admin roles every guard used allows.
      const roles = isAdmin ? Object.entries(ROLE_GUARDS).reduce((list, [fn, allowed]) => (uses(fn) ? list.filter((x) => allowed.includes(x)) : list), ALL_ROLES) : [];
      // the comment block right above the route
      const before = src.slice(0, m.index).split('\n');
      before.pop();
      const comment = [];
      while (before.length && /^\s*\/\//.test(before[before.length - 1])) comment.unshift(before.pop().replace(/^\s*\/\/\s?/, ''));
      // or a /** ... */ block ending on the line above (its first sentence lines, without @tags and the route line itself)
      if (!comment.length && /\*\/\s*$/.test(before[before.length - 1] ?? '')) {
        const block = [];
        while (before.length) { const l = before.pop(); block.unshift(l); if (/^\s*\/\*/.test(l)) break; }
        comment.push(...block.map((l) => l.replace(/^\s*\/\*\*?|\*\/\s*$|^\s*\*\s?/g, '').trim()).filter((l) => l && !l.startsWith('@') && !/^(GET|POST|PUT|PATCH|DELETE)\s+\//.test(l)));
      }
      routes.push({ file, line: lineOf(src, m.index), method, path, region, auth, roles, comment: comment.join(' ').trim(), order: k });
    });
  }

  const paths = {};
  for (const r of routes) {
    const resolve = resolverFor(r.file);
    const schemaFor = (target) => {
      const at = r.region.search(new RegExp(`\\.(?:safeParse|parse)\\(\\s*\\(?\\s*request\\.${target}\\b`));
      if (at < 0) {
        // Fields read off a cast: const q = request.query as Record<string, string>; ... q.shop, q['hmac']
        const alias = new RegExp(`const\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*\\(?\\s*request\\.${target}\\s+as\\s+Record`).exec(r.region)?.[1];
        if (alias) {
          const keys = [...new Set([...r.region.matchAll(new RegExp(`\\b${alias}(?:\\.([A-Za-z_$][\\w$]*)|\\[\\s*['"]([\\w-]+)['"]\\s*\\])`, 'g'))].map((x) => x[1] ?? x[2]))];
          if (keys.length) return { type: 'object', properties: Object.fromEntries(keys.map((k) => [k, { type: 'string' }])), description: 'Not validated by a schema in the API.' };
        }
        // No zod schema: fields destructured straight from the request (`const { a, b = 1, c: d } = request.body`): list them, untyped.
        const d = new RegExp(`const\\s*\\{([^}]*)\\}\\s*=\\s*\\(?\\s*request\\.${target}\\b`).exec(r.region);
        if (!d) return null;
        const keys = d[1].split(',').map((k) => k.trim().split(/[:=]/)[0].trim()).filter((k) => /^[A-Za-z_$][\w$]*$/.test(k));
        return keys.length ? { type: 'object', properties: Object.fromEntries(keys.map((k) => [k, {}])), description: 'Field names read by the handler. This endpoint has no schema in the API, so types and limits are not declared.' } : null;
      }
      // The schema is the expression that ends right before ".parse(": try each possible start (earliest first) and keep the first whose
      // parse ends exactly there. Works for inline z.object({...}), a named schema, and chains such as base.extend({...}).
      const from = Math.max(0, at - 6000);
      for (let s = from; s < at; s++) {
        if (!/[A-Za-z_$]/.test(r.region[s]) || /[\w$.]/.test(r.region[s - 1] ?? '')) continue;
        const reader = new ZodReader(r.region.slice(s, at), resolve);
        let schema;
        try { schema = reader.expr(); } catch { continue; }
        reader.ws();
        if (reader.i === at - s) return schema;
      }
      return { 'x-unparsed': 'schema expression' };
    };

    const params = [...r.path.matchAll(/:([A-Za-z0-9_]+)/g)].map((p) => p[1]);
    const oaPath = r.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    const uuidParams = /uuid\(\)\s*\.parse\(\s*\(?request\.params|uuid\.parse\(\s*\(?request\.params|\.uuid\(\)[\s\S]{0,40}\.parse\(request\.params/.test(r.region);
    const parameters = params.map((name) => ({ name, in: 'path', required: true, schema: { type: 'string', ...(uuidParams || /Id$/.test(name) && /uuid/.test(r.region) ? { format: 'uuid' } : {}) } }));
    const query = schemaFor('query');
    if (query?.properties) for (const [name, schema] of Object.entries(query.properties)) {
      const { description, ...rest } = schema;
      parameters.push({ name, in: 'query', required: (query.required ?? []).includes(name) && rest.default === undefined, schema: rest, ...(description ? { description } : {}) });
    }
    const hasQuery = (name) => parameters.some((p) => p.in === 'query' && p.name === name);
    // Paging through the shared helper pageOf(request.query, fallback = 50, max = 1000) in backend/src/lib/paging.ts
    const paged = /pageOf\(\s*request\.query\s*(?:,\s*(\d+))?\s*(?:,\s*(\d+))?\s*\)/.exec(r.region);
    if (paged) {
      const fallback = Number(paged[1] ?? 50); const max = Number(paged[2] ?? 1000);
      const add = (name, schema, description) => { if (!hasQuery(name)) parameters.push({ name, in: 'query', required: false, schema, description }); };
      add('page', { type: 'integer', minimum: 1 }, 'Page number, from 1. Wins over offset.');
      add('pageSize', { type: 'integer', minimum: 1, maximum: max, default: fallback }, `Rows per page (default ${fallback}, at most ${max}).`);
      add('limit', { type: 'integer', minimum: 1, maximum: max }, 'Same as pageSize (older name).');
      add('offset', { type: 'integer', minimum: 0 }, 'Rows to skip when page is not given.');
    }
    // Query read by a type cast instead of a schema: request.query as { status?: string }
    const cast = /request\.query\s+as\s+\{([^}]*)\}/.exec(r.region);
    if (cast) for (const f of cast[1].split(/[;,]/)) {
      const m = /^\s*([A-Za-z_$][\w$]*)\s*(\?)?\s*:\s*([^;,]+)/.exec(f); if (!m || hasQuery(m[1])) continue;
      parameters.push({ name: m[1], in: 'query', required: !m[2], schema: { type: /number/.test(m[3]) ? 'number' : 'string' }, description: 'Not validated by a schema in the API.' });
    }
    if (/idempotency-key/i.test(r.region)) parameters.push({ name: 'Idempotency-Key', in: 'header', required: /required|missing|must/i.test(r.region.slice(Math.max(0, r.region.search(/idempotency-key/i) - 200), r.region.search(/idempotency-key/i) + 300)), schema: { type: 'string', minLength: 16 }, description: 'A unique key per attempt: retrying with the same key never books twice.' });

    const SKIP_HEADERS = new Set(['cookie', 'user-agent', 'content-type', 'content-length', 'x-csrf-token', 'host', 'idempotency-key', 'origin', 'referer', 'accept', 'authorization', 'x-request-id']);
    for (const h of new Set([...r.region.matchAll(/request\.headers\[\s*['"`]([A-Za-z0-9-]+)['"`]\s*\]/g)].map((x) => x[1].toLowerCase()))) {
      if (SKIP_HEADERS.has(h) || h.startsWith('x-forwarded')) continue;
      parameters.push({ name: h, in: 'header', required: false, schema: { type: 'string' }, description: /hmac|signature/.test(h) ? 'Signature the provider sends; requests without a valid one are refused.' : 'Read by this endpoint.' });
    }
    if (/request\.headers\.authorization|request\.headers\[['"`]authorization/.test(r.region)) parameters.push({ name: 'Authorization', in: 'header', required: false, schema: { type: 'string' }, description: 'Read by this endpoint (for example a provider token as Bearer).' });
    const body = ['post', 'put', 'patch', 'delete'].includes(r.method) ? schemaFor('body') : null;
    const unparsed = JSON.stringify(body ?? {}).includes('x-unparsed') || JSON.stringify(query ?? {}).includes('x-unparsed');
    const checks = JSON.stringify(body ?? {}).includes('"x-checks"') || JSON.stringify(query ?? {}).includes('"x-checks"');

    // responses
    const success = /reply\.code\(\s*201\s*\)/.test(r.region) ? '201' : /reply\.code\(\s*202\s*\)/.test(r.region) ? '202' : /reply\.code\(\s*204\s*\)/.test(r.region) ? '204' : '200';
    const errors = new Map();
    const add = (code, err) => { if (!errors.has(code)) errors.set(code, new Set()); if (err) errors.get(code).add(err); };
    for (const x of r.region.matchAll(/(?:reply\.)?code\(\s*(\d{3})\s*\)\s*\.send\(\s*\{\s*error\s*:\s*['"`]([A-Z0-9_]+)['"`]/g)) if (x[1] >= '400') add(x[1], x[2]);
    for (const x of r.region.matchAll(/reply\.code\(\s*(\d{3})\s*\)/g)) if (x[1] >= '400') add(x[1]);
    for (const x of r.region.matchAll(/statusCode\s*:\s*(\d{3})/g)) if (x[1] >= '400') add(x[1]);
    for (const x of r.region.matchAll(/code\s*:\s*['"`]([A-Z][A-Z0-9_]{3,})['"`][^}]{0,80}statusCode\s*:\s*(\d{3})|statusCode\s*:\s*(\d{3})[^}]{0,80}code\s*:\s*['"`]([A-Z][A-Z0-9_]{3,})['"`]/g)) add(x[2] ?? x[3], x[1] ?? x[4]);
    if (body || query) add('400');
    if (r.auth !== 'public') add('401');
    const narrowed = r.auth === 'admin' && r.roles.length < ALL_ROLES.length;
    if (narrowed) add('403');
    if (['post', 'put', 'patch', 'delete'].includes(r.method) && r.auth !== 'public') add('403');
    const STATUS = { 400: 'Invalid input', 401: 'Not signed in (or the session expired)', 402: 'Not enough wallet balance', 403: 'Not allowed, or the CSRF token is missing', 404: 'Not found', 409: 'Conflict with the current state', 410: 'Gone', 413: 'Too large', 415: 'Unsupported file type', 422: 'Refused by a business rule', 429: 'Too many requests', 500: 'Server error', 502: 'The courier or provider answered with an error', 503: 'A provider is not configured or unavailable', 504: 'The courier did not answer in time' };
    const responses = { [success]: { description: success === '201' ? 'Created' : success === '202' ? 'Accepted' : success === '204' ? 'No content' : 'Success' } };
    for (const [code, set] of [...errors].sort()) responses[code] = { description: `${STATUS[code] ?? 'Error'}${set.size ? `. Error codes: ${[...set].sort().map((e) => `\`${e}\``).join(', ')}` : ''}` };

    const rel = relative(ROOT, r.file).replace(/\\/g, '/');
    const area = oaPath.split('/').filter(Boolean);
    const tag = area[0] !== 'v1' ? 'Service (API host only)' : area[1] === 'admin' ? `Admin · ${cap(area[2] ?? 'misc')}` : area[1] === 'webhooks' ? 'Webhooks' : cap(area[1] ?? 'misc');
    // Sets or clears the session cookie (sign in / out, impersonation): calling it here would replace the admin's own session, which shares
    // the nx_session cookie. The page blocks these unless the admin allows it. The heartbeat only refreshes the current session.
    const sessionChange = r.method !== 'get' && r.path !== '/v1/auth/heartbeat' && /startBrowserSession|setCookie\(|clearCookie\(|revokeSession\(/.test(r.region);
    const description = [
      r.comment.length > 140 ? r.comment : '',
      AUTH_TEXT[r.auth] + (narrowed ? ` Only these admin roles: ${r.roles.map((x) => `\`${x}\``).join(', ')}; other admins get 403.` : ''),
      sessionChange ? '**Changes the browser session.** Calling it here signs you in or out of THIS admin session (seller and admin share one session cookie), so the explorer blocks it unless you allow session changes.' : '',
      area[0] !== 'v1' ? 'Served only on the API host, not proxied to this site: *Try it out* will not reach it from here.' : '',
      unparsed ? 'Part of the input could not be read from the source and is shown as a free-form value: check the source.' : '',
      checks ? 'The input has extra cross-field checks in code (refine).' : '',
      `Source: \`${rel}:${r.line}\``,
    ].filter(Boolean).join('\n\n');
    const op = {
      tags: [tag],
      summary: r.comment ? r.comment.slice(0, 140) : `${r.method.toUpperCase()} ${oaPath}`,
      description,
      operationId: `${r.method}_${oaPath.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '')}`,
      'x-auth': r.auth,
      ...(r.auth === 'admin' ? { 'x-roles': r.roles } : {}),
      ...(sessionChange ? { 'x-session-change': true } : {}),
      ...(parameters.length ? { parameters } : {}),
      ...(body ? { requestBody: { required: !!(body.required?.length), content: { 'application/json': { schema: clean(body) } } } } : (['post', 'put', 'patch'].includes(r.method) ? { requestBody: { required: false, content: { 'application/json': { schema: { type: 'object' } } } } } : {})),
      responses,
      ...(r.auth === 'public' ? { security: [] } : {}),
    };
    (paths[oaPath] ??= {})[r.method] = op;
  }

  const sortedPaths = Object.fromEntries(Object.keys(paths).sort().map((p) => [p, Object.fromEntries(METHODS.filter((m) => paths[p][m]).map((m) => [m, paths[p][m]]))]));
  const tags = [...new Set(Object.values(sortedPaths).flatMap((p) => Object.values(p).map((o) => o.tags[0])))].sort((a, b) => (a.startsWith('Admin') === b.startsWith('Admin') ? a.localeCompare(b) : a.startsWith('Admin') ? 1 : -1));
  const count = Object.values(sortedPaths).reduce((n, p) => n + Object.keys(p).length, 0);
  return {
    openapi: '3.0.3',
    info: {
      title: 'NEXGO API',
      version: '1',
      description: `${count} endpoints, generated from the backend source (\`npm run api-spec\`). Requests go to this site's \`/v1\` proxy with your own session cookie, so they act on REAL data: prefer GET calls, and test changes on a test seller.`,
    },
    servers: [{ url: '/' }],
    tags: tags.map((name) => ({ name })),
    paths: sortedPaths,
  };
}

const cap = (s) => s.replace(/-/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
/** Drops the converter's private markers (x-optional) and keeps x-unparsed visible as a description. */
function clean(s) {
  if (Array.isArray(s)) return s.map(clean);
  if (!s || typeof s !== 'object') return s;
  const out = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === 'x-optional' || k === 'x-checks') continue;
    if (k === 'x-unparsed') { out.description = `${out.description ? `${out.description} ` : ''}(not read from source: ${v})`; continue; }
    out[k] = k === 'properties' ? Object.fromEntries(Object.entries(v).map(([p, ps]) => [p, clean(ps)])) : clean(v);
  }
  if (out.required && !out.required.length) delete out.required;
  return out;
}
export function cleanSpec(spec) { return JSON.parse(JSON.stringify(spec, (k, v) => (k === 'x-optional' || k === 'x-checks' ? undefined : v))); }

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const spec = cleanSpec(buildSpec());
  mkdirSync(dirname(OUTPUT), { recursive: true });
  writeFileSync(OUTPUT, `${JSON.stringify(spec, null, 1)}\n`);
  const n = Object.values(spec.paths).reduce((a, p) => a + Object.keys(p).length, 0);
  console.log(`Wrote ${relative(ROOT, OUTPUT)}: ${n} endpoints in ${spec.tags.length} groups`);
}
