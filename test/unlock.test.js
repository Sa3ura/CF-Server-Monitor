import assert from 'node:assert/strict';
import test from 'node:test';

import worker from '../src/index.js';
import { handleServerAPI } from '../src/handlers/dashboard.js';
import { generateToken } from '../src/middleware/auth.js';
import { buildRouteCheckCommand, buildUnlockCheckCommand } from '../src/frontend/utils/install-command.js';
import { clearAllCaches } from '../src/utils/cache.js';
import {
  getBestUnlockEntry,
  getUnlockRows,
  getUnlockStatusTier,
  normalizeUnlockResults,
  parseUnlockMeta,
  serializeUnlockMeta
} from '../src/utils/unlock.js';

function makeUnlockMockDb({ servers = [], settings = {}, missingColumnOnce = false } = {}) {
  let missingRemaining = missingColumnOnce ? 1 : 0;
  const existingCols = new Set(['id', 'name', 'is_hidden']);
  const updates = [];
  const alterStatements = [];
  return {
    updates,
    alterStatements,
    prepare(sql) {
      return {
        args: [],
        bind(...args) { this.args = args; return this; },
        async first() {
          if (sql.includes("key = 'site_options'")) return { value: JSON.stringify(settings) };
          if (sql.includes("key = 'appearance_options'")) return { value: '{}' };
          if (sql.includes('FROM servers WHERE id = ?')) {
            const found = servers.find(s => s.id === this.args[0]);
            return found ? { ...found } : null;
          }
          return null;
        },
        async all() {
          if (sql.includes('PRAGMA table_info(servers)')) {
            return { results: [...existingCols].map(name => ({ name })) };
          }
          if (sql.includes('FROM servers')) return { results: servers.map(s => ({ ...s })) };
          return { results: [] };
        },
        async run() {
          if (sql.startsWith('ALTER TABLE servers ADD COLUMN')) {
            alterStatements.push(sql);
            const m = sql.match(/ADD COLUMN\s+"?([a-zA-Z0-9_]+)"?/);
            if (m) existingCols.add(m[1]);
            return { success: true, meta: { changes: 0 } };
          }
          if (sql === 'UPDATE servers SET unlock_meta = ? WHERE id = ?') {
            if (missingRemaining > 0) {
              missingRemaining--;
              throw new Error('D1_ERROR: no such column: unlock_meta');
            }
            updates.push(this.args);
            const target = servers.find(s => s.id === this.args[1]);
            if (target) target.unlock_meta = this.args[0];
            return { success: true, meta: { changes: target ? 1 : 0 } };
          }
          return { success: true, meta: { changes: 1 } };
        }
      };
    }
  };
}

test('unlock helpers normalize statuses, regions and stacks', () => {
  const results = normalizeUnlockResults({
    v4: {
      netflix: { s: 'YES', r: 'us' },
      chatgpt: { s: 'web', r: 'United States' },
      gemini: { s: 'yes', r: 'twn' },
      bogus: { s: 'yes', r: 'US' },
      tiktok: { s: 'maybe', r: 'US' }
    },
    v6: { netflix: { s: 'originals' } },
    v5: { netflix: { s: 'yes' } }
  });
  assert.deepEqual(results, {
    v4: {
      netflix: { s: 'yes', r: 'US' },
      chatgpt: { s: 'web', r: '' },
      gemini: { s: 'yes', r: 'TWN' }
    },
    v6: { netflix: { s: 'originals', r: '' } }
  });

  assert.equal(normalizeUnlockResults(null), null);
  assert.equal(normalizeUnlockResults({ v4: { bogus: { s: 'yes' } } }), null);
  assert.equal(normalizeUnlockResults([]), null);

  const meta = parseUnlockMeta(JSON.stringify({ at: 1764000000000, ...results }));
  assert.equal(meta.at, 1764000000000);
  assert.equal(parseUnlockMeta(''), null);
  assert.equal(parseUnlockMeta('{not json'), null);
  assert.equal(serializeUnlockMeta('garbage'), '');
  assert.deepEqual(JSON.parse(serializeUnlockMeta(meta)), meta);

  const rows = getUnlockRows(meta);
  assert.deepEqual(rows.map(row => row.key), ['netflix', 'chatgpt', 'gemini']);
  assert.deepEqual(rows[0].v6, { s: 'originals', r: '' });
  assert.equal(rows[1].v6, null);
  assert.deepEqual(getUnlockRows(''), []);

  assert.equal(getBestUnlockEntry({ v4: { s: 'no', r: '' }, v6: { s: 'yes', r: 'US' } }).s, 'yes');
  assert.equal(getBestUnlockEntry({ v4: null, v6: null }), null);
  assert.equal(getUnlockStatusTier('yes'), 'good');
  assert.equal(getUnlockStatusTier('web'), 'partial');
  assert.equal(getUnlockStatusTier('no'), 'bad');
  assert.equal(getUnlockStatusTier('failed'), 'unknown');
});

test('POST /api/unlock validates auth/payload, bypasses Turnstile, recovers missing column and stores meta', async () => {
  clearAllCaches();
  const serverId = '550e8400-e29b-41d4-a716-446655440501';
  const server = { id: serverId, name: 'HK-Box', is_hidden: '0', unlock_meta: '' };
  const db = makeUnlockMockDb({
    servers: [server],
    settings: { turnstile_enabled: 'true', turnstile_secret_key: 'ts-secret', is_public: 'true' },
    missingColumnOnce: true
  });
  const env = { API_SECRET: 'secret-123', DB: db };
  const ctx = { waitUntil() {} };
  const post = (body) => worker.fetch(new Request('https://example.com/api/unlock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  }), env, ctx);
  const unlock = { v4: { netflix: { s: 'yes', r: 'hk' }, disney: { s: 'no', r: '' } } };

  assert.equal((await post({ id: serverId, secret: 'wrong', unlock })).status, 401);
  assert.equal((await post({ id: 'bad-id', secret: 'secret-123', unlock })).status, 400);
  assert.equal((await post({ id: serverId, secret: 'secret-123' })).status, 400);
  assert.equal((await post({ id: serverId, secret: 'secret-123', unlock: { v4: { foo: { s: 'yes' } } } })).status, 400);
  assert.equal((await post('{oops')).status, 400);
  assert.equal((await post({ id: '550e8400-e29b-41d4-a716-446655449999', secret: 'secret-123', unlock })).status, 404);
  assert.equal((await post(JSON.stringify({ id: serverId, secret: 'secret-123', pad: 'A'.repeat(17000) }))).status, 413);

  const before = Date.now();
  const res = await post({ id: serverId, secret: 'secret-123', unlock });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.success, true);
  assert.deepEqual(json.unlock_meta.v4, { netflix: { s: 'yes', r: 'HK' }, disney: { s: 'no', r: '' } });
  assert.ok(json.unlock_meta.at >= before);

  // 首次写入遇到缺列时自动补列并重试
  assert.ok(db.alterStatements.some(sql => sql.includes('unlock_meta')));
  assert.equal(db.updates.length, 1);
  assert.deepEqual(JSON.parse(server.unlock_meta), json.unlock_meta);
});

test('public server APIs only expose unlock_meta to private viewers unless show_unlock is on', async () => {
  const meta = JSON.stringify({ at: 1764000000000, v4: { netflix: { s: 'yes', r: 'US' } } });
  const serverRow = { id: '550e8400-e29b-41d4-a716-446655440502', name: 'US-West', history_partition_id: 2, is_hidden: '0', unlock_meta: meta };

  const fetchDetail = async (sys, headers = {}) => {
    clearAllCaches();
    const env = { API_SECRET: 'secret', DB: makeUnlockMockDb({ servers: [serverRow], settings: sys }) };
    const res = await handleServerAPI(new Request(`https://example.com/api/server?id=${serverRow.id}`, { headers }), env, sys);
    assert.equal(res.status, 200);
    return res.json();
  };
  const fetchList = async (sys) => {
    clearAllCaches();
    const env = { API_SECRET: 'secret', DB: makeUnlockMockDb({ servers: [serverRow], settings: sys }) };
    const res = await worker.fetch(new Request('https://example.com/api/servers'), env, { waitUntil() {} });
    assert.equal(res.status, 200);
    return res.json();
  };

  const hiddenSys = { password: 'hash', jwt_secret: 'x'.repeat(32), is_public: 'true', show_unlock: 'false' };
  assert.equal((await fetchDetail(hiddenSys)).unlock_meta, undefined);
  const listHidden = await fetchList(hiddenSys);
  assert.equal(listHidden.servers[0].unlock_meta, undefined);

  const token = await generateToken({ API_SECRET: 'secret' }, hiddenSys);
  assert.equal((await fetchDetail(hiddenSys, { Authorization: `Bearer ${token}` })).unlock_meta, meta);

  const publicSys = { ...hiddenSys, show_unlock: 'true' };
  assert.equal((await fetchDetail(publicSys)).unlock_meta, meta);
  const listPublic = await fetchList(publicSys);
  assert.equal(listPublic.servers[0].unlock_meta, meta);
});

test('buildUnlockCheckCommand quotes arguments and only adds -ua when customized', () => {
  assert.equal(
    buildUnlockCheckCommand({
      host: 'https://panel.example.com/',
      serverId: '550e8400-e29b-41d4-a716-446655440503',
      secret: "sec'ret"
    }),
    "curl -fsSL -A 'cfsm' 'https://panel.example.com/unlock-check.sh' | bash -s -- -id='550e8400-e29b-41d4-a716-446655440503' -secret='sec'\"'\"'ret' -url='https://panel.example.com'"
  );
  assert.equal(
    buildUnlockCheckCommand({
      host: 'https://panel.example.com',
      serverId: 'id-1',
      secret: 's',
      ua: 'my-waf-ua'
    }),
    "curl -fsSL -A 'my-waf-ua' 'https://panel.example.com/unlock-check.sh' | bash -s -- -id='id-1' -secret='s' -url='https://panel.example.com' -ua='my-waf-ua'"
  );
});

test('check commands append -schedule / -unschedule only for preset values', () => {
  const base = { host: 'https://panel.example.com', serverId: 'id-1', secret: 's' };
  assert.match(buildUnlockCheckCommand({ ...base, schedule: 'daily' }), / -schedule=daily$/);
  assert.match(buildUnlockCheckCommand({ ...base, schedule: '6h' }), / -schedule=6h$/);
  assert.match(buildUnlockCheckCommand({ ...base, schedule: 'off' }), / -unschedule$/);
  assert.doesNotMatch(buildUnlockCheckCommand({ ...base, schedule: '' }), /schedule/);
  // 非预设值（含注入尝试）一律忽略
  assert.doesNotMatch(buildUnlockCheckCommand({ ...base, schedule: 'daily; rm -rf /' }), /schedule|rm -rf/);

  assert.match(buildRouteCheckCommand({ ...base, ghProxy: 'https://ghfast.top/', schedule: 'weekly' }), / -ghproxy='https:\/\/ghfast\.top\/' -schedule=weekly$/);
  assert.match(buildRouteCheckCommand({ ...base, schedule: 'off' }), / -unschedule$/);
  assert.doesNotMatch(buildRouteCheckCommand(base), /schedule/);
});
