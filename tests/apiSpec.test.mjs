import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { OUTPUT, buildSpec, cleanSpec } from '../scripts/build-api-spec.mjs';

// Admin > API explorer reads lib/server/apiSpec.json, generated from backend/src/routes. These checks keep it honest.
const committed = JSON.parse(readFileSync(OUTPUT, 'utf8'));
const fresh = cleanSpec(buildSpec());
const ops = (spec) => Object.entries(spec.paths).flatMap(([path, methods]) => Object.entries(methods).map(([method, op]) => ({ path, method, op })));

test('the committed spec matches the backend source (run `npm run api-spec` after changing a route)', () => {
  assert.deepEqual(committed, fresh);
});

test('every app.<method>(path) route in backend/src/routes is listed', () => {
  const dir = join('backend', 'src', 'routes');
  const re = /\bapp\.(get|post|put|patch|delete)\(\s*(['"`])([^'"`$]+)\2\s*,/g;
  const listed = new Set(ops(fresh).map(({ path, method }) => `${method} ${path}`));
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
    for (const m of readFileSync(join(dir, file), 'utf8').matchAll(re)) {
      const path = m[3].replace(/:([A-Za-z_]\w*)/g, '{$1}');
      assert.ok(listed.has(`${m[1]} ${path}`), `${file}: ${m[1].toUpperCase()} ${m[3]} missing from the spec`);
    }
  }
});

test('every operation is read from source and says who may call it', () => {
  for (const { path, method, op } of ops(fresh)) {
    assert.ok(['public', 'seller', 'admin'].includes(op['x-auth']), `${method} ${path}: auth`);
    assert.ok(!JSON.stringify(op).includes('not read from source'), `${method} ${path}: unread input`);
    assert.match(op.description, /Source: `backend\/src\//, `${method} ${path}: source link`);
  }
});

test('role guards and session-changing calls are marked', () => {
  const op = (method, path) => fresh.paths[path][method];
  assert.deepEqual(op('post', '/v1/admin/cod-remittances/{cycleId}/remit')['x-roles'], ['super_admin', 'finance_admin']);
  assert.deepEqual(op('post', '/v1/admin/sellers/{sellerId}/rate-cards')['x-roles'], ['super_admin', 'operations_admin']);
  const sessionChange = ops(fresh).filter(({ op: o }) => o['x-session-change']).map(({ method, path }) => `${method} ${path}`);
  for (const must of ['post /v1/auth/login', 'post /v1/auth/logout', 'post /v1/admin/auth/logout', 'post /v1/admin/sellers/{sellerId}/impersonate']) {
    assert.ok(sessionChange.includes(must), `${must} not marked as session-changing`);
  }
  assert.ok(!sessionChange.includes('post /v1/auth/heartbeat'), 'the heartbeat only refreshes the session');
});

test('commented fields and plugin enums are read', () => {
  const body = fresh.paths['/v1/admin/sellers/{sellerId}/rate-cards'].post.requestBody.content['application/json'].schema;
  assert.ok(body.properties.replaceAll && body.properties.access, 'fields after a // comment');
  const agg = fresh.paths['/v1/admin/couriers'].post.requestBody.content['application/json'].schema.properties.aggregator;
  assert.deepEqual(agg.enum, ['lorrigo', 'shiprocket']);
});
