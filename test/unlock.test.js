import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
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

test('Gemini detects both app variants, rejects inconclusive responses and isolates IP stacks', () => {
  const gitBash = 'C:/Program Files/Git/bin/bash.exe';
  const bash = process.platform === 'win32' && existsSync(gitBash) ? gitBash : 'bash';
  const script = readFileSync(new URL('../public/unlock-check.sh', import.meta.url), 'utf8')
    .replace(/\r\n/g, '\n')
    .replace(/^SERVICES="(.*)"$/m, (_, services) =>
      `SERVICES="${services.split(' ').filter(s => ['youtube', 'gemini'].includes(s)).join(' ')}"`);
  // Exercise the real dual-stack loop without making network requests.
  const mock = String.raw`
curl() {
  local stack="$1" out="" url=""
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -o) shift; out="$1" ;;
      https://*) url="$1" ;;
    esac
    shift
  done
  case "$url" in
    https://www.cloudflare.com/*) return 0 ;;
    https://www.youtube.com/*)
      if [ "$stack" = -4 ]; then
        printf '%s' "$YT4" > "$out"
        echo "$YT_CODE4 $url"
        return "$YT_EXIT4"
      else
        printf '%s' "$YT6" > "$out"
      fi
      echo "200 $url"
      return 0 ;;
    https://gemini.google.com/*) ;;
    *) return 1 ;;
  esac
  if [ -e "$out" ]; then echo "stale response" >&2; return 1; fi
  if [ "$stack" = -4 ]; then
    printf '%s' "$BODY4" > "$out"
    echo "200 $url"
  else
    printf '%s' "$BODY6" > "$out"
    echo "$META6"
    return "$EXIT6"
  fi
}
`;
  const app = '/_/BardChatUi/ <chat-app-orchestrator id="app-root">,2,1,200,"JPN"';
  const full = '/_/BardChatUi/ <div id="gemini-full-app-root">,2,1,200,"USA"';
  function check(body4, body6, expected4, expected6, {
    meta = '200 https://gemini.google.com/app', exit = 0, yt4 = '', yt6 = '', ytCode4 = 200, ytExit4 = 0
  } = {}) {
    const result = spawnSync(bash, ['-s', '--', '-dry-run'], {
      input: mock + script,
      encoding: 'utf8',
      env: {
        ...process.env, BODY4: body4, BODY6: body6, META6: meta, EXIT6: String(exit),
        YT4: yt4, YT6: yt6, YT_CODE4: String(ytCode4), YT_EXIT4: String(ytExit4)
      }
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const { v4, v6 } = JSON.parse(result.stdout.trim().split('\n').at(-1)).unlock;
    assert.deepEqual([v4.gemini.s, v4.gemini.r], expected4);
    assert.deepEqual([v6.gemini.s, v6.gemini.r], expected6);
    if (ytCode4 !== 200 || ytExit4) assert.deepEqual(v4.youtube, { s: 'failed', r: '' });
    if (expected4[1] === 'CHN' && yt4) assert.deepEqual(v4.youtube, { s: 'no', r: 'CN' });
    if (expected6[1] === 'CHN' && yt6) assert.deepEqual(v6.youtube, { s: 'no', r: 'CN' });
  }
  const failed = ['failed', ''];
  check(app, full, ['yes', 'JPN'], ['yes', 'USA']);
  check(app, full, ['no', 'CHN'], ['yes', 'USA'], {
    yt4: 'https://www.google.cn/', yt6: 'Premium is not available in your country "countryCode":"US"'
  });
  check(app, full + '45631641,null,true', ['yes', 'JPN'], ['no', 'CHN'], {
    yt4: '"countryCode":"JP"', yt6: '"countryCode":"CN"'
  });
  check(app, full, ['yes', 'JPN'], ['yes', 'USA'], { yt4: 'www.google.cn', ytCode4: 429 });
  check(app, full, ['yes', 'JPN'], ['yes', 'USA'], { yt4: '"countryCode":"CN"', ytExit4: 28 });
  check(app.replace('JPN', 'CHN'), full.replace('USA', 'ZZZ'), ['no', 'CHN'], ['failed', 'ZZZ']);
  check(app + '45631641,null,false', String.raw`45631641\":true`, ['no', 'JPN'], ['yes', '']);
  check(',2,1,200,"JPN"', full, ['failed', 'JPN'], failed, { meta: '429 https://gemini.google.com/app' });
  check(app + 'Gemini is not available in your region', full, ['no', 'JPN'], failed, { meta: '200 https://www.google.com/sorry/' });
  check(app + 'id="captcha-form"', full, failed, failed, { exit: 28 });
});
