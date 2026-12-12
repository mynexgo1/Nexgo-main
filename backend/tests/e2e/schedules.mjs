// Email report schedules: every report type in the dropdown (incl. NDR and MIS, migration 0085) can be saved, read back and edited; unknown types are refused.
// Run through the runner: npm run test:e2e schedules
import { createRequire } from 'node:module';
const require = createRequire(new URL('../../package.json', import.meta.url));
const pg = require('pg');
const API = 'http://127.0.0.1:4011';
const db = new pg.Client({ connectionString: (process.env.E2E_DATABASE_URL || 'postgresql://nx@127.0.0.1:5544/nxd') }); await db.connect();
const out = []; const T = (n, ok, d = '') => out.push((ok ? 'PASS ' : 'FAIL ') + n + (d ? ' - ' + d : ''));
const client = () => {
  let jar = ''; let csrf = '';
  return async (m, p, b) => {
    const r = await fetch(API + p, { method: m, headers: { 'content-type': 'application/json', ...(jar ? { cookie: jar } : {}), ...(m !== 'GET' && csrf ? { 'x-csrf-token': csrf } : {}) }, body: b ? JSON.stringify(b) : undefined });
    const sc = r.headers.getSetCookie?.() ?? [];
    if (sc.length) {
      const kv = Object.fromEntries(jar.split('; ').filter(Boolean).map((x) => x.split(/=(.*)/s).slice(0, 2)));
      for (const c of sc) { const [k, v] = c.split(';')[0].split(/=(.*)/s); kv[k] = v; }
      jar = Object.entries(kv).map(([k, v]) => `${k}=${v}`).join('; '); csrf = decodeURIComponent(kv.nx_csrf || '');
    }
    let j = null; try { j = await r.json(); } catch { /* empty */ }
    return { s: r.status, j };
  };
};
const call = client();
const su = await call('POST', '/v1/auth/signup', { fullName: 'Schedule Tester', email: `sch${Date.now()}@example.com`, password: 'Str0ng-Passw0rd!x', businessName: 'Sched Co', legalName: 'Sched Co', phone: '9876543210' });
T('Seller signs up', su.s === 201, String(su.s));
const base = { frequency: 'daily', runTimes: ['09:00'], fromDaysAgo: 1, toDaysAgo: 0, toEmails: ['ops@example.com'], ccEmails: [], bccEmails: [], statusFilter: [] };
const ids = {};
for (const t of ['pickup_pending', 'delivery', 'delivery_failed', 'ndr', 'mis']) {
  const r = await call('POST', '/v1/email-schedules', { ...base, reportType: t });
  T(`A "${t}" schedule saves`, (r.s === 201 || r.s === 200) && r.j?.report_type === t, `${r.s} ${JSON.stringify(r.j).slice(0, 140)}`);
  ids[t] = r.j?.id;
}
const list = await call('GET', '/v1/email-schedules');
const types = (list.j?.items ?? list.j ?? []).map((x) => x.report_type).sort();
T('All five read back', JSON.stringify(types) === JSON.stringify(['delivery', 'delivery_failed', 'mis', 'ndr', 'pickup_pending']), JSON.stringify(types));
const ed = await call('PUT', `/v1/email-schedules/${ids.pickup_pending}`, { ...base, reportType: 'ndr', frequency: 'weekly' });
T('An existing schedule can be switched to the NDR report', ed.s === 200 && ed.j?.report_type === 'ndr' && ed.j?.frequency === 'weekly', `${ed.s} ${JSON.stringify(ed.j).slice(0, 140)}`);
const bad = await call('POST', '/v1/email-schedules', { ...base, reportType: 'everything' });
T('An unknown report type is refused', bad.s === 400, String(bad.s));
let dbRefused = false;
try { await db.query("UPDATE email_schedules SET report_type = 'everything' WHERE id = $1", [ids.mis]); } catch { dbRefused = true; }
T('The database itself still refuses an unknown type', dbRefused);
console.log(out.join('\n'));
console.log(`\n${out.filter((x) => x.startsWith('PASS')).length}/${out.length} passed`);
await db.end();
process.exit(out.some((x) => x.startsWith('FAIL')) ? 1 : 0);
