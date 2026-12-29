import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import test from 'node:test';

import worker from '../src/index.js';
import { handleAdminAPI } from '../src/handlers/admin.js';
import { handleServerAPI } from '../src/handlers/dashboard.js';
import { generateToken } from '../src/middleware/auth.js';
import {
  buildNodeDetailEmbed,
  buildPingCommandEmbed,
  buildStatusCommandEmbed
} from '../src/services/discord.js';
import { buildRouteCheckCommand } from '../src/frontend/utils/install-command.js';
import { clearAllCaches } from '../src/utils/cache.js';
import {
  detectRouteTypeFromHops,
  extractServerRoutes,
  formatRouteSummary,
  getRouteTier,
  normalizeRouteLabel,
  stripLegacyOutboundRoutes
} from '../src/utils/routeType.js';

function makeRouteMockDb({
  servers = [],
  settings = {},
  appearance = {},
  simulateMissingRouteColsOnce = false
} = {}) {
  let missingColsRemaining = simulateMissingRouteColsOnce ? 1 : 0;
  const routeCols = ['route_ct', 'route_cu', 'route_cm'];
  const existingCols = new Set([
    'id', 'name', 'server_group', 'region', 'tags', 'note', 'price', 'billing_cycle',
    'auto_renewal', 'currency', 'expire_date', 'traffic_limit', 'traffic_calc_type',
    'traffic_alert_percent', 'traffic_alert_state', 'interface', 'reset_day',
    'collect_interval', 'report_interval', 'wss_report_interval', 'connection_mode',
    'ping_mode', 'auto_update', 'custom_ct', 'custom_cu', 'custom_cm', 'custom_bd',
    'node_1', 'node_2', 'node_3', 'node_4', 'rx_correction', 'tx_correction',
    'offline_notify_disabled', 'ip_change_notify_disabled', 'is_hidden', 'sort_order',
    'history_partition_id', 'timestamp', 'last_ipv4', 'last_ipv6', 'pending_ip',
    'pending_ip_count', 'ddns_enabled', 'ddns_domain', 'ddns_record_type',
    ...(simulateMissingRouteColsOnce ? [] : routeCols)
  ]);
  const editUpdates = [];
  const alterStatements = [];

  return {
    editUpdates,
    alterStatements,
    prepare(sql) {
      return {
        args: [],
        bind(...args) { this.args = args; return this; },
        async first() {
          if (sql.includes("key = 'site_options'")) {
            return { value: JSON.stringify(settings) };
          }
          if (sql.includes("key = 'appearance_options'")) {
            return { value: JSON.stringify(appearance) };
          }
          if (sql.includes('FROM servers WHERE id = ?')) {
            return servers.find(s => s.id === this.args[0]) || null;
          }
          return null;
        },
        async all() {
          if (sql.includes('PRAGMA table_info(servers)')) {
            return { results: [...existingCols].map(name => ({ name })) };
          }
          if (sql.includes('FROM servers')) {
            return { results: servers };
          }
          return { results: [] };
        },
        async run() {
          if (sql.startsWith('ALTER TABLE servers ADD COLUMN')) {
            alterStatements.push(sql);
            const m = sql.match(/ADD COLUMN\s+"?([a-zA-Z0-9_]+)"?/);
            if (m) existingCols.add(m[1]);
            return { success: true, meta: { changes: 0 } };
          }
          if (sql.startsWith('UPDATE servers SET route_')) {
            if (missingColsRemaining > 0) {
              missingColsRemaining--;
              throw new Error('no such column: route_ct');
            }
            const setPart = sql.match(/^UPDATE servers SET (.+?) WHERE id = \?$/)[1];
            const fields = setPart.split(',').map(part => part.split('=')[0].trim());
            const id = this.args[this.args.length - 1];
            const target = servers.find(s => s.id === id);
            if (target) {
              fields.forEach((field, idx) => {
                target[field] = this.args[idx];
              });
            }
            return { success: true, meta: { changes: target ? 1 : 0 } };
          }
          if (sql.includes('UPDATE servers') && sql.includes('route_ct = ?')) {
            editUpdates.push({ sql, args: this.args });
            const id = this.args[this.args.length - 1];
            const target = servers.find(s => s.id === id);
            if (target) {
              const setPart = sql.replace(/\s+/g, ' ').match(/SET (.+?) WHERE id = \?/)[1];
              const fields = setPart.split(',').map(part => part.split('=')[0].trim().replace(/"/g, ''));
              fields.forEach((field, idx) => {
                if (field.startsWith('route_')) target[field] = this.args[idx];
              });
            }
            return { success: true, meta: { changes: target ? 1 : 0 } };
          }
          return { success: true, meta: { changes: 1 } };
        }
      };
    }
  };
}

test('legacy outbound columns are stripped without changing return routes or other metadata', () => {
  const current = { route_ct: 'CN2 GIA', route_cu: '9929', route_cm: 'CMIN2', unlock_meta: '{}' };
  const row = {
    ...current, route_go_ct: '163', route_go_cu: '4837', route_go_cm: 'CMI',
    route_go_meta: '{}', route_go_schedule_disabled: '1'
  };
  assert.equal(stripLegacyOutboundRoutes(row), row);
  assert.deepEqual(row, current);
  assert.deepEqual(stripLegacyOutboundRoutes(row), current);
});

test('routeType helpers normalize, classify tiers, extract summaries, and detect CT/CU/CM hops', () => {
  assert.equal(normalizeRouteLabel('  <b>CN2\nGIA</b>  '), 'bCN2 GIA/b');
  assert.equal(normalizeRouteLabel('  CN2   GIA  ').length, 7);
  assert.equal(normalizeRouteLabel('X'.repeat(50)).length, 32);

  assert.equal(getRouteTier('CN2 GIA'), 'premium');
  assert.equal(getRouteTier('9929'), 'premium');
  assert.equal(getRouteTier('CMIN2'), 'premium');
  assert.equal(getRouteTier('CN2 GT'), 'optimized');
  assert.equal(getRouteTier('4837'), 'optimized');
  assert.equal(getRouteTier('CMI'), 'optimized');
  assert.equal(getRouteTier('163'), 'standard');
  assert.equal(getRouteTier('Custom Line'), 'default');
  assert.equal(getRouteTier(''), '');

  const sampleServer = { route_ct: 'CN2 GIA', route_cu: '9929', route_cm: '  CMIN2  ' };
  const routes = extractServerRoutes(sampleServer, { ct: '电信', cu: '联通', cm: '移动' });
  assert.deepEqual(routes, [
    { key: 'ct', field: 'route_ct', label: '电信', value: 'CN2 GIA', tier: 'premium' },
    { key: 'cu', field: 'route_cu', label: '联通', value: '9929', tier: 'premium' },
    { key: 'cm', field: 'route_cm', label: '移动', value: 'CMIN2', tier: 'premium' }
  ]);
  assert.equal(
    formatRouteSummary(sampleServer, { ct: 'CT', cu: 'CU', cm: 'CM' }, { codeStyle: true }),
    'CT `CN2 GIA` · CU `9929` · CM `CMIN2`'
  );

  // 历史数据或旧面板仍可能返回去程字段，不能影响回程标签、评级或通知。
  const legacyServer = { ...sampleServer, route_go_ct: '163', route_go_meta: '{"ct":{"route":"163","city":"Tokyo"}}' };
  assert.deepEqual(extractServerRoutes(legacyServer, { ct: '电信', cu: '联通', cm: '移动' }), routes);
  assert.deepEqual(extractServerRoutes({ route_go_ct: '163' }), []);
  assert.equal(formatRouteSummary({ route_go_ct: '163' }), '');

  // CT hop detection
  assert.equal(detectRouteTypeFromHops('ct', '4 59.43.138.1 AS4809 China Telecom'), 'CN2 GIA');
  assert.equal(detectRouteTypeFromHops('ct', '8 59.43.159.97 * [CN2-BackBone] Shanghai\n9 61.152.24.202 AS4812 [CHINANET-SH]'), 'CN2 GIA');
  assert.equal(detectRouteTypeFromHops('ct', '7 162.219.85.145 AS10099 [CUG-BACKBONE]\n10 218.105.2.150 AS9929 [CNC-BACKBONE]\n11 202.97.16.65 AS4134 [CHINANET-BB]\n14 61.172.92.30 AS4812'), '9929');
  assert.equal(detectRouteTypeFromHops('ct', '3 202.97.50.1 AS4134\n4 59.43.138.1 AS4809'), 'CN2 GT');
  assert.equal(detectRouteTypeFromHops('ct', '3 202.97.50.1 AS4134'), '163');
  assert.equal(detectRouteTypeFromHops('ct', '9 61.152.24.202 AS4812 [CHINANET-SH]'), '163');
  assert.equal(detectRouteTypeFromHops('ct', '4 203.1.1.1 AS23764 CTGNet'), 'CTGNet');
  assert.equal(detectRouteTypeFromHops('ct', '4 223.120.2.1 AS58453 CMI'), 'CMI');
  assert.equal(detectRouteTypeFromHops('ct', '4 219.158.3.1 AS4837 China Unicom'), '4837');

  // CU hop detection
  assert.equal(detectRouteTypeFromHops('cu', '4 218.105.2.1 AS9929 China Unicom'), '9929');
  assert.equal(detectRouteTypeFromHops('cu', '4 59.43.159.97 * [CN2-BackBone]'), 'CN2 GIA');
  assert.equal(detectRouteTypeFromHops('cu', '4 219.158.3.1 AS4837 China Unicom'), '4837');
  assert.equal(detectRouteTypeFromHops('cu', '4 103.1.1.1 AS10099 CUII'), 'CUG');

  // CM hop detection
  assert.equal(detectRouteTypeFromHops('cm', '4 221.183.55.10 AS58807 China Mobile'), 'CMIN2');
  assert.equal(detectRouteTypeFromHops('cm', '4 59.43.159.97 * [CN2-BackBone]\n9 221.176.22.1 AS9808'), 'CN2 GIA');
  assert.equal(detectRouteTypeFromHops('cm', '4 219.158.3.1 AS4837 China Unicom'), '4837');
  assert.equal(detectRouteTypeFromHops('cm', '4 223.120.2.1 AS58453 CMI'), 'CMI');
});

test('three-network classification uses the same backbone evidence for each destination', () => {
  for (const carrier of ['ct', 'cu', 'cm']) {
    for (const [hops, label] of [
      ['3 202.97.1.1 AS4134', '163'],
      ['3 AS4134\n4 AS4809', 'CN2 GT'],
      ['3 AS23764', 'CTGNet'],
      ['3 AS10099', 'CUG'],
      ['3 221.183.55.10 AS9808', 'CMI'],
      ['3 221.183.55.10 AS58807', 'CMIN2'],
      ['3 159.43.0.1 AS48090\n4 10.59.43.1', ''],
      ['172.16.0.4 -> 59.43.1.1, 30 hops max\n1 *', ''],
      ['  3.|-- 202.97.1.1', '163'],
      ['  3:  219.158.1.1', '4837'],
      ['traceroute to 59.43.1.1\n1 * * *', '']
    ]) assert.equal(detectRouteTypeFromHops(carrier, hops), label, carrier + ' ' + hops);
  }
});

test('route-check.sh retries failed attempts, rotates targets and omits unknown routes', t => {
  const bash = spawnSync('bash', ['-c', 'test -f public/route-check.sh']);
  if (bash.error?.code === 'ENOENT' || (process.platform === 'win32' && bash.status !== 0)) {
    return t.skip('Bash with workspace access required');
  }
  const result = spawnSync('bash', ['test/route-check.sh'], { encoding: 'utf8', timeout: 20000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

test('POST /api/route validates auth/payload, bypasses Turnstile, recovers missing columns, and clears cache', async () => {
  clearAllCaches();
  const serverId = '550e8400-e29b-41d4-a716-446655440101';
  const server = {
    id: serverId,
    name: 'JP-Box',
    is_hidden: '0',
    route_ct: '',
    route_cu: '4837',
    route_cm: ''
  };
  const db = makeRouteMockDb({
    servers: [server],
    settings: { turnstile_enabled: 'true', turnstile_secret_key: 'ts-secret', is_public: 'true' },
    simulateMissingRouteColsOnce: true
  });
  const env = { API_SECRET: 'secret-123', DB: db };
  const ctx = { waitUntil() {} };

  const postRoute = (body, headers = { 'Content-Type': 'application/json' }) =>
    worker.fetch(new Request('https://example.com/api/route', {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body)
    }), env, ctx);

  // Invalid secret -> 401
  assert.equal((await postRoute({ id: serverId, secret: 'wrong', route_ct: 'CN2 GIA' })).status, 401);

  // Invalid UUID -> 400
  assert.equal((await postRoute({ id: 'bad-id', secret: 'secret-123', route_ct: 'CN2 GIA' })).status, 400);

  // Missing route fields -> 400
  assert.equal((await postRoute({ id: serverId, secret: 'secret-123' })).status, 400);

  // Unknown UUID -> 404
  assert.equal((await postRoute({ id: '550e8400-e29b-41d4-a716-446655449999', secret: 'secret-123', route_ct: '163' })).status, 404);

  // Oversized body (>16KB) -> 413
  assert.equal((await postRoute(JSON.stringify({ id: serverId, secret: 'secret-123', route_ct: 'A'.repeat(17000) }))).status, 413);

  // Valid partial update bypasses Turnstile, triggers addServerColumns on missing column, retries and preserves omitted route_cu
  const okRes = await postRoute({
    id: serverId,
    secret: 'secret-123',
    route_ct: 'CN2   GIA',
    route_cm: 'CMIN2'
  });
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.deepEqual(okJson, {
    success: true,
    id: serverId,
    route_ct: 'CN2 GIA',
    route_cu: '4837',
    route_cm: 'CMIN2'
  });
  assert.equal(server.route_ct, 'CN2 GIA');
  assert.equal(server.route_cu, '4837');
  assert.equal(server.route_cm, 'CMIN2');
  assert.ok(db.alterStatements.some(sql => sql.includes('route_ct')));

  const hidden = await postRoute({ id: serverId, secret: 'secret-123', route_cu: '路由隐藏' });
  assert.equal(hidden.status, 200);
  assert.equal((await hidden.json()).route_cu, '路由隐藏');
  assert.equal(server.route_cu, '路由隐藏');
  assert.equal(formatRouteSummary(server), 'CT CN2 GIA · CU 路由隐藏 · CM CMIN2');
});

test('admin edit, export_servers, and public /api/server preserve three-network route fields', async () => {
  clearAllCaches();
  const sys = { password: 'hash', jwt_secret: 'x'.repeat(32), is_public: 'true' };
  const serverRow = {
    id: '550e8400-e29b-41d4-a716-446655440202',
    name: 'US-West',
    history_partition_id: 2,
    is_hidden: '0',
    route_ct: 'CN2 GIA',
    route_cu: '9929',
    route_cm: 'CMIN2'
  };
  const db = makeRouteMockDb({ servers: [serverRow], settings: sys });
  const env = { API_SECRET: 'secret', DB: db };
  const token = await generateToken(env, sys);

  const editRes = await handleAdminAPI(new Request('https://example.com/admin/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({
      action: 'edit',
      id: serverRow.id,
      name: 'US-West',
      collect_interval: 0,
      report_interval: 60,
      wss_report_interval: 2,
      reset_day: 1,
      connection_mode: 'http',
      ping_mode: 'tcp',
      route_ct: 'CN2 GT',
      route_cu: '4837',
      route_cm: 'CMI'
    })
  }), env, sys);
  assert.equal(editRes.status, 200);
  assert.equal(db.editUpdates.length, 1);
  assert.doesNotMatch(db.editUpdates[0].sql, /route_go_/);
  assert.deepEqual(db.editUpdates[0].args.slice(-4), ['CN2 GT', '4837', 'CMI', serverRow.id]);
  assert.equal(serverRow.route_ct, 'CN2 GT');
  assert.equal(serverRow.route_cu, '4837');
  assert.equal(serverRow.route_cm, 'CMI');

  const publicRes = await handleServerAPI(
    new Request(`https://example.com/api/server?id=${serverRow.id}`),
    env,
    sys
  );
  assert.equal(publicRes.status, 200);
  const publicJson = await publicRes.json();
  assert.equal(publicJson.route_ct, 'CN2 GT');
  assert.equal(publicJson.route_cu, '4837');
  assert.equal(publicJson.route_cm, 'CMI');

  const exportRes = await handleAdminAPI(new Request('https://example.com/admin/api', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'export_servers' })
  }), env, sys);
  assert.equal(exportRes.status, 200);
  const exportJson = await exportRes.json();
  assert.equal(exportJson.servers[0].route_ct, 'CN2 GT');
  assert.equal(exportJson.servers[0].route_cu, '4837');
  assert.equal(exportJson.servers[0].route_cm, 'CMI');
});

test('buildRouteCheckCommand formats quoted shell probe command and Discord Embeds render three-net routes', () => {
  const cmd = buildRouteCheckCommand({
    host: 'https://panel.example.com/',
    serverId: '550e8400-e29b-41d4-a716-446655440303',
    secret: "sec'ret"
  });
  assert.equal(
    cmd,
    "curl -fsSL -A 'cfsm' 'https://panel.example.com/route-check.sh' | bash -s -- -id='550e8400-e29b-41d4-a716-446655440303' -secret='sec'\"'\"'ret' -url='https://panel.example.com'"
  );

  const customCmd = buildRouteCheckCommand({
    host: 'https://panel.example.com/',
    serverId: '550e8400-e29b-41d4-a716-446655440303',
    secret: 'sec123',
    ua: 'my-waf-ua',
    ghProxy: 'https://ghfast.top/'
  });
  assert.equal(
    customCmd,
    "curl -fsSL -A 'my-waf-ua' 'https://panel.example.com/route-check.sh' | bash -s -- -id='550e8400-e29b-41d4-a716-446655440303' -secret='sec123' -url='https://panel.example.com' -ua='my-waf-ua' -ghproxy='https://ghfast.top/'"
  );

  const now = 1764000000000;
  const server = {
    id: 'srv-route-1',
    name: 'HK-BGP',
    route_go_ct: '163',
    region: 'hk',
    route_ct: 'CN2 GIA',
    route_cu: '9929',
    route_cm: 'CMIN2'
  };
  const metricsMap = new Map([['srv-route-1', {
    timestamp: now - 5000,
    cpu: 12.5,
    ram_total: 2048,
    ram_used: 512,
    disk_total: 20480,
    disk_used: 4096,
    net_in_speed: 1024,
    net_out_speed: 2048,
    ping_ct: 32,
    loss_ct: 0,
    ping_cu: 45,
    loss_cu: 0,
    ping_cm: 38,
    loss_cm: 0
  }]]);
  const settings = { notification_language: 'zh', custom_ct_name: '电信', custom_cu_name: '联通', custom_cm_name: '移动' };

  const statusEmbed = buildStatusCommandEmbed([server], metricsMap, new Map(), now, settings);
  assert.match(statusEmbed.fields[0].value, /🛤️ 电信 CN2 GIA · 联通 9929 · 移动 CMIN2/);

  const customStatusEmbed = buildStatusCommandEmbed([server], metricsMap, new Map(), now, {
    ...settings,
    discord_status_template: '{{#servers}}{{name}}: {{routes}} ({{route_ct}}/{{route_cu}}/{{route_cm}})\n{{/servers}}'
  });
  assert.equal(
    customStatusEmbed.description,
    'HK-BGP: 电信 CN2 GIA · 联通 9929 · 移动 CMIN2 (CN2 GIA/9929/CMIN2)'
  );

  const nodeEmbed = buildNodeDetailEmbed(server, metricsMap, new Map(), now, settings);
  const routeField = nodeEmbed.fields.find(f => f.name.includes('三网线路'));
  assert.ok(routeField);
  assert.equal(routeField.value, '电信 `CN2 GIA` · 联通 `9929` · 移动 `CMIN2`');

  const pingSingleEmbed = buildPingCommandEmbed([server], metricsMap, new Map(), now, settings, server);
  assert.equal(pingSingleEmbed.fields[0].name, '🟢 电信 [CN2 GIA]');
  assert.equal(pingSingleEmbed.fields[1].name, '🟢 联通 [9929]');
  assert.equal(pingSingleEmbed.fields[2].name, '🟢 移动 [CMIN2]');

  const pingAllEmbed = buildPingCommandEmbed([server], metricsMap, new Map(), now, settings);
  assert.match(pingAllEmbed.fields[0].value, /电信 \[CN2 GIA\] \*\*32ms\*\*/);
});
