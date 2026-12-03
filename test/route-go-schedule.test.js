import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseRouteGoScheduleState,
  ROUTE_GO_JOB_TIMEOUT_MS,
  ROUTE_GO_RATE_LIMIT_BACKOFF_MS,
  ROUTE_GO_STATE_KEY,
  runScheduledRouteGo
} from '../src/services/routeGoSchedule.js';
import { handleAdminAPI } from '../src/handlers/admin.js';
import { handleServerAPI } from '../src/handlers/dashboard.js';
import { generateToken } from '../src/middleware/auth.js';
import { clearAllCaches } from '../src/utils/cache.js';
import { normalizeRouteGoSchedule } from '../src/utils/settings.js';

const MIN = 60 * 1000;
const T0 = Date.UTC(2026, 0, 5, 3, 0, 0);
const ID_A = '550e8400-e29b-41d4-a716-446655440a01';
const ID_B = '550e8400-e29b-41d4-a716-446655440a02';
const ID_C = '550e8400-e29b-41d4-a716-446655440a03';

function makeDb(servers, settings = {}) {
  const queries = [];
  return {
    queries,
    settings,
    prepare(sql) {
      queries.push(sql);
      return {
        args: [],
        bind(...args) { this.args = args; return this; },
        async first() {
          if (sql === 'SELECT value FROM settings WHERE key = ?') {
            const value = settings[this.args[0]];
            return value === undefined ? null : { value };
          }
          if (sql.includes('FROM servers WHERE id = ?')) {
            const found = servers.find(s => s.id === this.args[0]);
            return found ? { ...found } : null;
          }
          return null;
        },
        async all() {
          if (sql.startsWith('SELECT * FROM servers')) return { results: servers.map(s => ({ ...s })) };
          return { results: [] };
        },
        async run() {
          if (sql.startsWith('INSERT INTO settings')) {
            settings[this.args[0]] = this.args[1];
          } else if (sql.startsWith('UPDATE servers SET route_go_')) {
            const fields = sql.match(/^UPDATE servers SET (.+) WHERE id = \?$/)[1]
              .split(',').map(part => part.split('=')[0].trim());
            const target = servers.find(s => s.id === this.args[fields.length]);
            fields.forEach((field, idx) => { target[field] = this.args[idx]; });
          }
          return { success: true, meta: { changes: 1 } };
        }
      };
    }
  };
}

function finished(hops, probe = { city: 'Shanghai', country: 'CN', asn: 4812, network: 'CT' }) {
  return {
    status: 'finished',
    results: [{
      probe,
      result: { status: 'finished', hops: hops.map(([ip, asn]) => ({ resolvedAddress: ip, resolvedHostname: null, asn: asn ? [asn] : [] })) }
    }]
  };
}
const inProgress = { status: 'in-progress', results: [{ probe: {}, result: { status: 'in-progress' } }] };

function carrierOf(body) {
  const asns = body.locations.map(l => l.asn);
  if (asns.includes(4134)) return 'ct';
  if (asns.includes(4837)) return 'cu';
  return 'cm';
}

// 可编程的 Globalping 假接口：POST 建测量，GET 按 id 返回当前设定的结果
function makeGlobalping() {
  const calls = [];
  const results = {};
  let postStatus = 202;
  let seq = 0;
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), method, body, auth: init.headers?.Authorization });
    if (method === 'POST') {
      if (postStatus !== 202) return new Response(JSON.stringify({ error: { message: 'limited' } }), { status: postStatus });
      const id = `${carrierOf(body)}-${body.measurementOptions.protocol.toLowerCase()}-${++seq}`;
      return new Response(JSON.stringify({ id }), { status: 202 });
    }
    const id = String(url).split('/').pop();
    const key = Object.keys(results).find(prefix => id.startsWith(prefix));
    return new Response(JSON.stringify(key ? results[key] : inProgress), { status: 200 });
  };
  return {
    calls,
    results,
    fetchImpl,
    setPostStatus(status) { postStatus = status; },
    posts: () => calls.filter(c => c.method === 'POST'),
    reset() { calls.length = 0; }
  };
}

test('normalizeRouteGoSchedule accepts presets only; state parser drops malformed entries', () => {
  assert.equal(normalizeRouteGoSchedule('Daily'), 'daily');
  assert.equal(normalizeRouteGoSchedule('12h'), '12h');
  assert.equal(normalizeRouteGoSchedule('6h'), '');
  assert.equal(normalizeRouteGoSchedule(undefined), '');

  const state = parseRouteGoScheduleState(JSON.stringify({
    job: { id: ID_A, protocol: 'weird', measurements: { ct: 'ok_1', cu: '../bad', bd: 'x' }, startedAt: 5 },
    checked: { [ID_A]: 10, 'not-a-uuid': 20, [ID_B]: 'nan' },
    lastStartAt: -1
  }));
  assert.deepEqual(state.job, { id: ID_A, protocol: 'icmp', measurements: { ct: 'ok_1' }, startedAt: 5 });
  assert.deepEqual(state.checked, { [ID_A]: 10 });
  assert.equal(state.lastStartAt, 0);
  assert.equal(parseRouteGoScheduleState('{oops').job, null);
});

test('scheduled outbound check is a no-op without touching D1 when disabled', async () => {
  const env = { DB: { prepare() { throw new Error('should not query'); } } };
  assert.deepEqual(await runScheduledRouteGo(env, { route_go_schedule: '' }), { status: 'disabled' });
  assert.deepEqual(await runScheduledRouteGo(env, { route_go_schedule: 'hourly' }), { status: 'disabled' });
});

test('scheduled outbound check runs one node at a time: ICMP, poll, TCP retry, then spacing and idle rescans', async () => {
  clearAllCaches();
  const servers = [
    { id: ID_A, name: 'A', last_ipv4: '203.0.113.10', timestamp: T0 - MIN, route_go_cm: 'CMIN2', route_go_meta: '' },
    { id: ID_B, name: 'B-offline', last_ipv4: '203.0.113.11', timestamp: T0 - 2 * 24 * 60 * MIN },
    { id: ID_C, name: 'C-no-ip', last_ipv4: '', timestamp: T0 - MIN }
  ];
  const db = makeDb(servers);
  const env = { DB: db };
  const sys = { route_go_schedule: 'daily', globalping_token: 'tok_1' };
  const gp = makeGlobalping();
  const tick = (offset) => runScheduledRouteGo(env, sys, { now: T0 + offset, fetchImpl: gp.fetchImpl });

  // 1) 发起 A 的 ICMP 测量；B 离线、C 无 IP 被跳过
  let res = await tick(0);
  assert.equal(res.status, 'started');
  assert.equal(res.id, ID_A);
  assert.equal(gp.posts().length, 3);
  assert.ok(gp.posts().every(c => c.body.target === '203.0.113.10' && c.body.measurementOptions.protocol === 'ICMP'));
  assert.ok(gp.calls.every(c => c.auth === 'Bearer tok_1'));
  let state = parseRouteGoScheduleState(db.settings[ROUTE_GO_STATE_KEY]);
  assert.equal(state.job.id, ID_A);
  assert.equal(state.checked[ID_A], T0);

  // 2) 仍在测量中：不写库
  gp.reset();
  const savedBefore = db.settings[ROUTE_GO_STATE_KEY];
  res = await tick(MIN);
  assert.equal(res.status, 'pending');
  assert.equal(gp.posts().length, 0);
  assert.equal(db.settings[ROUTE_GO_STATE_KEY], savedBefore);

  // 3) 完成：电信 / 联通写回；移动识别不出 → 用 TCP 补测
  gp.results['ct-icmp'] = finished([['202.97.41.198', 4134], ['59.43.1.1', 4809]]);
  gp.results['cu-icmp'] = finished([['153.35.113.1', 4837], ['219.158.15.245', 4837]]);
  gp.results['cm-icmp'] = finished([['221.183.92.194', 9808]]);
  gp.reset();
  res = await tick(2 * MIN);
  assert.equal(res.status, 'retrying');
  assert.equal(servers[0].route_go_ct, 'CN2 GT');
  assert.equal(servers[0].route_go_cu, '4837');
  assert.equal(servers[0].route_go_cm, 'CMIN2', '识别失败的运营商保留原值');
  assert.deepEqual(gp.posts().map(c => [carrierOf(c.body), c.body.measurementOptions.protocol, c.body.measurementOptions.port]), [['cm', 'TCP', 443]]);
  state = parseRouteGoScheduleState(db.settings[ROUTE_GO_STATE_KEY]);
  assert.equal(state.job.protocol, 'tcp');
  assert.deepEqual(Object.keys(state.job.measurements), ['cm']);

  // 4) TCP 补测完成：写回移动线路，任务结束
  gp.results['cm-tcp'] = finished([['221.183.92.194', 9808], ['223.120.16.241', 58453]], { city: 'Guangzhou', country: 'CN', asn: 9808 });
  res = await tick(3 * MIN);
  assert.equal(res.status, 'done');
  assert.equal(servers[0].route_go_cm, 'CMI');
  const meta = JSON.parse(servers[0].route_go_meta);
  assert.equal(meta.ct.protocol, 'icmp');
  assert.equal(meta.cm.protocol, 'tcp');
  assert.equal(meta.cm.city, 'Guangzhou');
  assert.equal(meta.cm.at, T0 + 3 * MIN);
  assert.equal(parseRouteGoScheduleState(db.settings[ROUTE_GO_STATE_KEY]).job, null);

  // 5) 两台之间至少间隔 5 分钟
  gp.reset();
  res = await tick(4 * MIN);
  assert.equal(res.status, 'waiting');
  assert.equal(gp.calls.length, 0);

  // 6) 没有到期节点：记录下次扫描时间（最多 1 小时后）
  res = await tick(6 * MIN);
  assert.equal(res.status, 'idle');
  state = parseRouteGoScheduleState(db.settings[ROUTE_GO_STATE_KEY]);
  assert.equal(state.nextScanAt, T0 + 6 * MIN + 60 * MIN);
  assert.equal(state.nextScanFor, 'daily');

  // 7) 扫描时间未到：不读节点列表
  clearAllCaches();
  db.queries.length = 0;
  res = await tick(7 * MIN);
  assert.equal(res.status, 'idle');
  assert.ok(!db.queries.some(sql => sql.startsWith('SELECT * FROM servers')));

  // 8) 改了频率后不沿用旧的扫描时间；A 在 12 小时后到期
  res = await runScheduledRouteGo(env, { ...sys, route_go_schedule: '12h' }, { now: T0 + 12 * 60 * MIN + MIN, fetchImpl: gp.fetchImpl });
  assert.equal(res.status, 'started');
  assert.equal(res.id, ID_A);
});

test('scheduled outbound check backs off on rate limits, finalizes timed-out jobs and prunes deleted nodes', async () => {
  clearAllCaches();
  const servers = [
    { id: ID_A, name: 'A', last_ipv4: '203.0.113.10', timestamp: T0, route_go_meta: '' }
  ];
  const db = makeDb(servers, {
    [ROUTE_GO_STATE_KEY]: JSON.stringify({ checked: { [ID_C]: T0 - 99 * MIN } })
  });
  const env = { DB: db };
  const sys = { route_go_schedule: 'weekly' };
  const gp = makeGlobalping();
  const tick = (offset) => runScheduledRouteGo(env, sys, { now: T0 + offset, fetchImpl: gp.fetchImpl });

  // 被限流：冷却 1 小时，且不把 A 记为已检测
  gp.setPostStatus(429);
  let res = await tick(0);
  assert.equal(res.status, 'start-failed');
  let state = parseRouteGoScheduleState(db.settings[ROUTE_GO_STATE_KEY]);
  assert.equal(state.backoffUntil, T0 + ROUTE_GO_RATE_LIMIT_BACKOFF_MS);
  assert.equal(state.checked[ID_A], undefined);
  assert.equal(state.checked[ID_C], undefined, '已删除节点的记录被清理');

  gp.reset();
  res = await tick(30 * MIN);
  assert.equal(res.status, 'backoff');
  assert.equal(gp.calls.length, 0);

  // 冷却结束后重新发起；联通一直没完成，超时后按已有结果收尾
  gp.setPostStatus(202);
  res = await tick(61 * MIN);
  assert.equal(res.status, 'started');
  gp.results['ct-icmp'] = finished([['202.97.41.198', 4134], ['218.30.54.214', 4134]]);
  gp.results['cm-icmp'] = finished([['221.183.92.194', 9808], ['223.119.8.1', 58807]]);
  res = await tick(62 * MIN);
  assert.equal(res.status, 'pending');

  gp.reset();
  res = await tick(61 * MIN + ROUTE_GO_JOB_TIMEOUT_MS);
  assert.equal(res.status, 'done');
  assert.equal(servers[0].route_go_ct, '163');
  assert.equal(servers[0].route_go_cm, 'CMIN2');
  assert.equal(servers[0].route_go_cu, undefined);
  assert.equal(gp.posts().length, 0, '超时未完成的运营商不再补测');
  assert.equal(parseRouteGoScheduleState(db.settings[ROUTE_GO_STATE_KEY]).job, null);

  // 关闭期间遗留的旧任务：重新开启时直接丢弃，不写回结果
  db.settings[ROUTE_GO_STATE_KEY] = JSON.stringify({
    job: { id: ID_A, protocol: 'icmp', measurements: { cu: 'cu-icmp-old' }, startedAt: T0 },
    lastStartAt: T0
  });
  gp.results['cu-icmp'] = finished([['153.35.113.1', 4837], ['218.105.2.150', 9929]]);
  gp.reset();
  res = await tick(24 * 60 * MIN);
  assert.equal(res.status, 'dropped');
  assert.equal(gp.calls.length, 0);
  assert.equal(servers[0].route_go_cu, undefined);
});

test('scheduled outbound check skips nodes excluded via route_go_schedule_disabled', async () => {
  clearAllCaches();
  const servers = [
    { id: ID_A, name: 'A-excluded', last_ipv4: '203.0.113.10', timestamp: T0, route_go_schedule_disabled: '1' },
    { id: ID_B, name: 'B', last_ipv4: '203.0.113.11', timestamp: T0, route_go_schedule_disabled: '0' }
  ];
  const db = makeDb(servers);
  const gp = makeGlobalping();
  const run = (offset) => runScheduledRouteGo({ DB: db }, { route_go_schedule: 'daily' }, { now: T0 + offset, fetchImpl: gp.fetchImpl });

  let res = await run(0);
  assert.equal(res.status, 'started');
  assert.equal(res.id, ID_B);
  assert.ok(gp.posts().every(c => c.body.target === '203.0.113.11'));

  // B 测完后只剩被排除的 A：进入空闲，不会去测 A
  gp.results['ct-icmp'] = finished([['202.97.41.198', 4134], ['218.30.54.214', 4134]]);
  gp.results['cu-icmp'] = finished([['153.35.113.1', 4837], ['219.158.15.245', 4837]]);
  gp.results['cm-icmp'] = finished([['221.183.92.194', 9808], ['223.119.8.1', 58807]]);
  assert.equal((await run(MIN)).status, 'done');
  gp.reset();
  res = await run(6 * MIN);
  assert.equal(res.status, 'idle');
  assert.equal(gp.calls.length, 0);
});

test('admin edit saves route_go_schedule_disabled, auto-adds the column on old databases, and hides it publicly', async () => {
  clearAllCaches();
  const sys = { password: 'hash', jwt_secret: 'x'.repeat(32), is_public: 'true' };
  const server = { id: ID_A, name: 'A', history_partition_id: 1, is_hidden: '0', route_go_schedule_disabled: '1' };
  let missingOnce = true;
  const edits = [];
  const alters = [];
  const db = {
    prepare(sql) {
      return {
        args: [],
        bind(...args) { this.args = args; return this; },
        async first() {
          if (sql.includes("key = 'site_options'")) return { value: JSON.stringify(sys) };
          if (sql.includes('FROM servers WHERE id = ?')) return { ...server };
          return null;
        },
        async all() {
          if (sql.includes('PRAGMA table_info(servers)')) return { results: [{ name: 'id' }, { name: 'name' }] };
          return { results: [{ ...server }] };
        },
        async run() {
          if (sql.startsWith('ALTER TABLE servers ADD COLUMN')) alters.push(sql);
          if (sql.includes('UPDATE servers') && sql.includes('route_go_schedule_disabled = COALESCE(?, route_go_schedule_disabled)')) {
            if (missingOnce) {
              missingOnce = false;
              throw new Error('D1_ERROR: no such column: route_go_schedule_disabled');
            }
            edits.push(this.args);
          }
          return { success: true, meta: { changes: 1 } };
        }
      };
    }
  };
  const env = { API_SECRET: 'secret', DB: db };
  const token = await generateToken(env, sys);
  const edit = (extra) => handleAdminAPI(new Request('https://example.com/admin/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      action: 'edit', id: ID_A, name: 'A',
      collect_interval: 0, report_interval: 60, wss_report_interval: 2, reset_day: 1, connection_mode: 'http', ping_mode: 'tcp',
      ...extra
    })
  }), env, sys);

  // 旧库缺列：自动补列并重试，一次保存就成功
  const res = await edit({ route_go_schedule_disabled: '1' });
  assert.equal(res.status, 200);
  assert.ok(alters.some(sql => sql.includes('route_go_schedule_disabled')));
  assert.equal(edits.length, 1);
  assert.equal(edits[0].at(-2), '1');
  assert.equal(edits[0].at(-1), ID_A);

  // 旧版前端不带该字段：绑定 null，由 COALESCE 保留原值
  assert.equal((await edit({})).status, 200);
  assert.equal(edits[1].at(-2), null);

  const publicRes = await handleServerAPI(new Request(`https://example.com/api/server?id=${ID_A}`), env, sys);
  assert.equal(publicRes.status, 200);
  assert.equal((await publicRes.json()).route_go_schedule_disabled, undefined);
});
