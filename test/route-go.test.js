import assert from 'node:assert/strict';
import test from 'node:test';

import { handleAdminAPI } from '../src/handlers/admin.js';
import { handleRouteGoPollAction, handleRouteGoStartAction } from '../src/handlers/routeGo.js';
import { generateToken } from '../src/middleware/auth.js';
import {
  buildOutboundMeasurementBody,
  normalizeGlobalpingToken,
  resolveOutboundTarget,
  summarizeOutboundMeasurement
} from '../src/services/globalping.js';
import { clearAllCaches } from '../src/utils/cache.js';
import {
  detectOutboundRouteFromHops,
  extractServerRoutes,
  formatRouteSummary,
  getServerRouteEntry
} from '../src/utils/routeType.js';

const SERVER_ID = '550e8400-e29b-41d4-a716-446655440909';

const hop = (ip, asn) => ({ ip, asns: asn ? [asn] : [] });

function makeDb(server) {
  const updates = [];
  return {
    updates,
    prepare(sql) {
      return {
        args: [],
        bind(...args) { this.args = args; return this; },
        async first() {
          if (sql.includes("key = 'site_options'") || sql.includes("key = 'appearance_options'")) return null;
          if (sql.includes('FROM servers WHERE id = ?')) return this.args[0] === server.id ? server : null;
          return null;
        },
        async all() { return { results: [] }; },
        async run() {
          if (sql.startsWith('UPDATE servers SET route_go_')) {
            const fields = sql.match(/^UPDATE servers SET (.+) WHERE id = \?$/)[1]
              .split(',').map(part => part.split('=')[0].trim());
            fields.forEach((field, idx) => { server[field] = this.args[idx]; });
            updates.push({ sql, args: this.args });
          }
          return { success: true, meta: { changes: 1 } };
        }
      };
    }
  };
}

function mockGlobalping(handler) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const call = { url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : null };
    calls.push(call);
    const { status = 200, json } = handler(call);
    return new Response(JSON.stringify(json), { status, headers: { 'Content-Type': 'application/json' } });
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

function finishedMeasurement(hops, probe = { city: 'Wuxi', country: 'CN', asn: 4837, network: 'CHINA UNICOM China169 Backbone' }) {
  return {
    status: 'finished',
    results: [{
      probe,
      result: {
        status: 'finished',
        hops: hops.map(([ip, asn]) => ({ resolvedAddress: ip, resolvedHostname: null, asn: asn ? [asn] : [] }))
      }
    }]
  };
}

test('detectOutboundRouteFromHops classifies China-side exit backbones', () => {
  // 真实探针结果：西安电信 → 202.97 骨干直出
  assert.equal(detectOutboundRouteFromHops('ct', [hop('192.168.5.1'), hop('100.64.0.1'), hop('202.97.41.198', 4134), hop('218.30.54.214', 4134), hop('104.16.132.229', 13335)]), '163');
  assert.equal(detectOutboundRouteFromHops('ct', [hop('61.152.1.1', 4812), hop('202.97.50.1', 4134), hop('59.43.138.1', 4809)]), 'CN2 GT');
  assert.equal(detectOutboundRouteFromHops('ct', [hop('61.152.1.1', 4812), hop('59.43.246.1', 4809)]), 'CN2 GIA');
  assert.equal(detectOutboundRouteFromHops('ct', [hop('61.152.1.1', 4812), hop('69.194.160.1', 23764)]), 'CTGNet');
  // 只有省网 AS4134 跳点、看不到骨干时不能猜成 163
  assert.equal(detectOutboundRouteFromHops('ct', [hop('218.30.53.105', 4134), hop('62.115.140.184', 1299)]), '');

  // 真实探针结果：无锡联通 → 219.158 出口
  assert.equal(detectOutboundRouteFromHops('cu', [hop('153.35.113.1', 4837), hop('219.158.15.245', 4837), hop('219.158.33.194', 4837), hop('141.101.72.113', 13335)]), '4837');
  assert.equal(detectOutboundRouteFromHops('cu', [hop('153.35.113.1', 4837), hop('218.105.2.150', 9929)]), '9929');
  assert.equal(detectOutboundRouteFromHops('cu', [hop('153.35.113.1', 4837), hop('162.219.85.145', 10099)]), 'CUG');
  // 节点本身挂在 CN2 上时，联通去程仍应判为自家 4837 出口
  assert.equal(detectOutboundRouteFromHops('cu', [hop('219.158.3.1', 4837), hop('59.43.180.1', 4809)]), '4837');

  // 真实探针结果：广州移动 → CMI
  assert.equal(detectOutboundRouteFromHops('cm', [hop('183.233.109.205', 9808), hop('221.183.92.194', 9808), hop('223.120.16.241', 58453), hop('223.119.64.110', 58453)]), 'CMI');
  assert.equal(detectOutboundRouteFromHops('cm', [hop('221.183.92.194', 9808), hop('223.119.8.1', 58807)]), 'CMIN2');
  assert.equal(detectOutboundRouteFromHops('cm', [hop('221.183.92.194', 9808)]), '');

  assert.equal(detectOutboundRouteFromHops('bd', [hop('202.97.1.1')]), '');
  assert.equal(detectOutboundRouteFromHops('ct', null), '');
});

test('getServerRouteEntry combines outbound and return routes', () => {
  const labels = { go: '去', back: '回' };
  assert.equal(getServerRouteEntry({}, 'ct', labels), null);
  assert.deepEqual(getServerRouteEntry({ route_ct: 'CN2 GIA' }, 'ct', labels), {
    value: 'CN2 GIA', go: '', back: 'CN2 GIA', tier: 'premium', title: ''
  });
  assert.equal(getServerRouteEntry({ route_ct: 'CN2 GIA', route_go_ct: 'CN2 GIA' }, 'ct', labels).value, 'CN2 GIA');

  const mixed = getServerRouteEntry({
    route_ct: 'CN2 GIA',
    route_go_ct: '163',
    route_go_meta: JSON.stringify({ ct: { route: '163', city: "Xi'an", country: 'CN', asn: 4134 } })
  }, 'ct', labels);
  assert.equal(mixed.value, '去163 回CN2 GIA');
  assert.equal(mixed.tier, 'standard');
  assert.equal(mixed.title, "去: 163 (Xi'an, CN AS4134)\n回: CN2 GIA");

  // 手动改过去程后，探针信息不再匹配，title 不展示旧探针
  const edited = getServerRouteEntry({
    route_go_cu: '9929',
    route_go_meta: JSON.stringify({ cu: { route: '4837', city: 'Wuxi', asn: 4837 } })
  }, 'cu', labels);
  assert.equal(edited.value, '去9929');
  assert.equal(edited.title, '去: 9929');

  const routes = extractServerRoutes({ route_go_cm: 'CMI', route_cm: 'CMIN2' }, { cm: '移动' });
  assert.equal(routes.length, 1);
  assert.equal(routes[0].value, 'Out CMI Ret CMIN2');
  assert.equal(
    formatRouteSummary({ route_go_cm: 'CMI', route_cm: 'CMIN2' }, { cm: '移动' }, { directionLabels: labels }),
    '移动 去CMI 回CMIN2'
  );
});

test('Globalping helpers build carrier-filtered MTR requests and summarize results', () => {
  const body = buildOutboundMeasurementBody({ target: '203.0.113.10', carrier: 'cu', protocol: 'tcp' });
  assert.equal(body.type, 'mtr');
  assert.equal(body.limit, 1);
  assert.deepEqual(body.measurementOptions, { packets: 3, protocol: 'TCP', port: 443 });
  assert.ok(body.locations.every(loc => loc.tags[0] === 'eyeball-network'));
  assert.ok(body.locations.some(loc => loc.asn === 4837));
  assert.equal(buildOutboundMeasurementBody({ target: '2001:db8::1', carrier: 'ct' }).measurementOptions.ipVersion, 6);
  assert.throws(() => buildOutboundMeasurementBody({ target: '1.1.1.1', carrier: 'bd' }));

  assert.equal(resolveOutboundTarget({ last_ipv4: '203.0.113.10', last_ipv6: '2001:db8::1' }), '203.0.113.10');
  assert.equal(resolveOutboundTarget({ last_ipv4: '', last_ipv6: '2001:db8::1' }), '2001:db8::1');
  assert.equal(resolveOutboundTarget({ last_ipv4: 'not-an-ip' }), '');
  assert.equal(normalizeGlobalpingToken(' abc<script>123 '), 'abcscript123');

  assert.equal(summarizeOutboundMeasurement('cu', { status: 'in-progress', results: [] }).status, 'in-progress');
  assert.equal(summarizeOutboundMeasurement('cu', { status: 'finished', results: [{ probe: {}, result: { status: 'failed' } }] }).status, 'failed');
  const summary = summarizeOutboundMeasurement('cu', finishedMeasurement([['153.35.113.1', 4837], ['219.158.15.245', 4837], [null, null]]));
  assert.equal(summary.status, 'finished');
  assert.equal(summary.route, '4837');
  assert.deepEqual(summary.probe, { city: 'Wuxi', country: 'CN', asn: 4837, network: 'CHINA UNICOM China169 Backbone' });
});

test('route_go_start/poll create Globalping measurements, then persist classified routes only', async () => {
  clearAllCaches();
  const server = { id: SERVER_ID, name: 'HK', last_ipv4: '203.0.113.10', route_go_cm: 'CMIN2', route_go_meta: '' };
  const db = makeDb(server);
  const env = { DB: db };
  const sys = { globalping_token: 'tok_123' };

  let created = 0;
  const gp = mockGlobalping(call => {
    if (call.method === 'POST') {
      const carrier = call.body.locations.some(l => l.asn === 4134) ? 'ct' : call.body.locations.some(l => l.asn === 4837) ? 'cu' : 'cm';
      if (carrier === 'cm' && call.body.locations[0].tags) return { status: 422, json: { error: { message: 'No suitable probes' } } };
      created++;
      return { status: 202, json: { id: `m${carrier}${created}` } };
    }
    if (call.url.endsWith('/mct1') || call.url.endsWith('/mct2')) {
      return { json: finishedMeasurement([['202.97.41.198', 4134], ['59.43.1.1', 4809]], { city: 'Shanghai', country: 'CN', asn: 4812 }) };
    }
    if (call.url.includes('/mcu')) return { json: finishedMeasurement([['153.35.113.1', 4837], ['219.158.15.245', 4837]]) };
    return { json: finishedMeasurement([['221.183.92.194', 9808]], { city: 'Guangzhou', country: 'CN', asn: 9808 }) };
  });

  try {
    const startRes = await handleRouteGoStartAction({ env, sys, data: { id: SERVER_ID } });
    assert.equal(startRes.status, 200);
    const start = await startRes.json();
    assert.deepEqual(Object.keys(start.measurements).sort(), ['cm', 'ct', 'cu']);
    assert.deepEqual(start.errors, {});
    const posts = gp.calls.filter(c => c.method === 'POST');
    assert.equal(posts.length, 4, 'CM 家宽探针缺失时应去掉 eyeball 标签重试一次');
    assert.ok(posts.every(c => c.body.target === '203.0.113.10'));
    assert.ok(gp.calls.every(c => c.headers.Authorization === 'Bearer tok_123'));

    const badPoll = await handleRouteGoPollAction({ env, sys, data: { id: SERVER_ID, measurements: { ct: '../evil' } } });
    assert.equal(badPoll.status, 400);

    const pollRes = await handleRouteGoPollAction({ env, sys, data: { id: SERVER_ID, measurements: start.measurements } });
    assert.equal(pollRes.status, 200);
    const poll = await pollRes.json();
    assert.equal(poll.done, true);
    assert.equal(poll.results.ct.route, 'CN2 GT');
    assert.equal(poll.results.cu.route, '4837');
    assert.equal(poll.results.cm.route, '');
    // 识别失败的移动保留原值
    assert.deepEqual(poll.routes, { route_go_ct: 'CN2 GT', route_go_cu: '4837', route_go_cm: 'CMIN2' });
    assert.equal(server.route_go_ct, 'CN2 GT');
    assert.equal(server.route_go_cu, '4837');
    assert.equal(server.route_go_cm, 'CMIN2');
    const meta = JSON.parse(server.route_go_meta);
    assert.equal(meta.ct.city, 'Shanghai');
    assert.equal(meta.ct.route, 'CN2 GT');
    assert.equal(meta.cm, undefined);
  } finally {
    gp.restore();
  }
});

test('route_go_start reports missing target and Globalping rate limits; actions require admin auth', async () => {
  clearAllCaches();
  const server = { id: SERVER_ID, name: 'NoIP', last_ipv4: '', last_ipv6: '' };
  const env = { DB: makeDb(server), API_SECRET: 'secret' };

  const noTarget = await handleRouteGoStartAction({ env, sys: {}, data: { id: SERVER_ID } });
  assert.equal(noTarget.status, 400);
  assert.equal((await noTarget.json()).error, 'routeGoNoTarget');

  server.last_ipv4 = '203.0.113.10';
  const gp = mockGlobalping(() => ({ status: 429, json: { error: { message: 'rate limit' } } }));
  try {
    clearAllCaches();
    const limited = await handleRouteGoStartAction({ env, sys: {}, data: { id: SERVER_ID, carriers: ['ct'] } });
    assert.equal(limited.status, 429);
    assert.equal((await limited.json()).error, 'globalpingRateLimited');
  } finally {
    gp.restore();
  }

  const unauth = await handleAdminAPI(new Request('https://example.com/admin/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'route_go_start', id: SERVER_ID })
  }), env, { password: 'hash', jwt_secret: 'x'.repeat(32) });
  assert.equal(unauth.status, 401);

  const sys = { password: 'hash', jwt_secret: 'x'.repeat(32) };
  const token = await generateToken(env, sys);
  const badId = await handleAdminAPI(new Request('https://example.com/admin/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'route_go_poll', id: 'nope', measurements: {} })
  }), env, sys);
  assert.equal(badId.status, 400);
});
