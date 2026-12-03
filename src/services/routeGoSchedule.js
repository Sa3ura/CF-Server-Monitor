import { addServerColumns } from '../database/updateDatabase.js';
import {
  createOutboundMeasurement,
  fetchMeasurement,
  isValidMeasurementId,
  resolveOutboundTarget,
  summarizeOutboundMeasurement
} from './globalping.js';
import { clearServersListCache, getAllServers, getServerDetail } from '../utils/cache.js';
import { isEnabledFlag } from '../utils/serverBilling.js';
import { normalizeRouteLabel, ROUTE_CARRIERS, ROUTE_GO_META_FIELD, ROUTE_GO_PREFIX } from '../utils/routeType.js';
import { debug, normalizeRouteGoSchedule, ROUTE_GO_SCHEDULE_INTERVALS_MS } from '../utils/settings.js';

// 去程定时检测：去程只能由面板调 Globalping 国内探针来测，节点自己测不到，
// 所以定时任务放在 Worker 的每分钟 cron 里，一次只处理一台节点：
//   空闲时按间隔挑一台「最久没测」的节点发起 ICMP 测量 → 之后每分钟轮询一次 →
//   完成后写回线路；ICMP 识别不出的运营商再用 TCP:443 补测一轮（与后台手动检测一致）。
// 状态存在 settings 表的单独 key 里，不进 site_options，避免和设置保存互相覆盖。

export const ROUTE_GO_STATE_KEY = 'route_go_schedule_state';
// 两台节点之间至少间隔 5 分钟，每小时最多 12 台 × 最多 6 次测量，远低于 Globalping 匿名额度
export const ROUTE_GO_START_GAP_MS = 5 * 60 * 1000;
// Globalping MTR 通常 20–60 秒完成；超过 3 分钟仍未完成就按现有结果收尾
export const ROUTE_GO_JOB_TIMEOUT_MS = 3 * 60 * 1000;
// 超过 30 分钟还没收尾的任务视为遗留任务
const ROUTE_GO_STALE_JOB_MS = 30 * 60 * 1000;
// 被限流后暂停 1 小时
export const ROUTE_GO_RATE_LIMIT_BACKOFF_MS = 60 * 60 * 1000;
// 超过 1 天没上报的节点视为离线，跳过（IP 可能已失效）
export const ROUTE_GO_STALE_REPORT_MS = 24 * 60 * 60 * 1000;
// 没有到期节点时最多 1 小时重新扫描一次，让新加的 / 恢复上线的节点能及时排上
const ROUTE_GO_RESCAN_MS = 60 * 60 * 1000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseJsonObject(raw) {
  try {
    const parsed = JSON.parse(String(raw || '{}'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const toTime = (value) => {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : 0;
};

function normalizeJob(job) {
  if (!job || typeof job !== 'object' || !UUID_RE.test(String(job.id || ''))) return null;
  const measurements = {};
  for (const carrier of ROUTE_CARRIERS) {
    const id = job.measurements?.[carrier];
    if (isValidMeasurementId(id)) measurements[carrier] = id;
  }
  if (Object.keys(measurements).length === 0) return null;
  return {
    id: String(job.id),
    protocol: job.protocol === 'tcp' ? 'tcp' : 'icmp',
    measurements,
    startedAt: toTime(job.startedAt)
  };
}

export function parseRouteGoScheduleState(raw) {
  const parsed = parseJsonObject(raw);
  const checked = {};
  if (parsed.checked && typeof parsed.checked === 'object' && !Array.isArray(parsed.checked)) {
    for (const [id, at] of Object.entries(parsed.checked)) {
      if (UUID_RE.test(id) && toTime(at)) checked[id] = toTime(at);
    }
  }
  return {
    job: normalizeJob(parsed.job),
    lastStartAt: toTime(parsed.lastStartAt),
    backoffUntil: toTime(parsed.backoffUntil),
    nextScanAt: toTime(parsed.nextScanAt),
    nextScanFor: normalizeRouteGoSchedule(parsed.nextScanFor),
    checked
  };
}

async function loadState(db) {
  const row = await db.prepare('SELECT value FROM settings WHERE key = ?').bind(ROUTE_GO_STATE_KEY).first();
  return parseRouteGoScheduleState(row?.value);
}

async function saveState(db, state) {
  await db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).bind(ROUTE_GO_STATE_KEY, JSON.stringify(state)).run();
}

/**
 * 把一轮去程检测结果写回节点：识别出线路的运营商更新 route_go_* 与探针元数据，其余保留原值。
 * 后台手动检测（routeGo 轮询）和定时检测共用。
 * @returns {{updates: object, meta: object}}
 */
export async function saveRouteGoResults(env, server, results, protocol, now = Date.now()) {
  const meta = parseJsonObject(server?.[ROUTE_GO_META_FIELD]);
  const updates = {};
  for (const [carrier, summary] of Object.entries(results || {})) {
    if (!ROUTE_CARRIERS.includes(carrier)) continue;
    const route = normalizeRouteLabel(summary?.route);
    if (!route) continue;
    updates[`${ROUTE_GO_PREFIX}${carrier}`] = route;
    meta[carrier] = { route, ...(summary.probe || {}), protocol, at: now };
  }

  if (Object.keys(updates).length > 0) {
    updates[ROUTE_GO_META_FIELD] = JSON.stringify(meta);
    const fields = Object.keys(updates);
    const sql = `UPDATE servers SET ${fields.map(field => `${field} = ?`).join(', ')} WHERE id = ?`;
    const runUpdate = () => env.DB.prepare(sql).bind(...fields.map(field => updates[field]), server.id).run();
    try {
      await runUpdate();
    } catch (e) {
      if (!/no such column|has no column/i.test(String(e?.message || e))) throw e;
      await addServerColumns(env.DB);
      await runUpdate();
    }
    clearServersListCache();
  }

  return { updates, meta };
}

async function startMeasurements({ target, carriers, protocol, token, fetchImpl }) {
  const settled = await Promise.allSettled(carriers.map(carrier => (
    createOutboundMeasurement({ target, carrier, protocol, token, fetchImpl })
  )));
  const measurements = {};
  let rateLimited = false;
  settled.forEach((item, index) => {
    if (item.status === 'fulfilled') {
      measurements[carriers[index]] = item.value;
    } else if (item.reason?.message === 'globalpingRateLimited') {
      rateLimited = true;
    }
  });
  return { measurements, rateLimited };
}

async function advanceJob(env, state, { now, token, fetchImpl }) {
  const job = state.job;
  // 定时检测关闭期间遗留的旧任务（重新开启时才会走到这里）直接丢弃，不把过期结果记成刚测的
  if (now - job.startedAt > ROUTE_GO_STALE_JOB_MS) {
    state.job = null;
    await saveState(env.DB, state);
    return { status: 'dropped', id: job.id };
  }
  const server = await getServerDetail(env.DB, job.id, true);
  if (!server) {
    state.job = null;
    await saveState(env.DB, state);
    return { status: 'dropped', id: job.id };
  }

  const carriers = Object.keys(job.measurements);
  const settled = await Promise.allSettled(carriers.map(carrier => (
    fetchMeasurement({ id: job.measurements[carrier], token, fetchImpl })
  )));
  const timedOut = now - job.startedAt >= ROUTE_GO_JOB_TIMEOUT_MS;
  const results = {};
  let pending = false;
  settled.forEach((item, index) => {
    const carrier = carriers[index];
    if (item.status === 'rejected') {
      // 测量已过期 / 不存在视为失败；其他错误（网络抖动、限流）下一分钟再试
      if (item.reason?.message === 'globalpingMeasurementNotFound') {
        results[carrier] = { status: 'failed', route: '', probe: null };
      } else {
        pending = true;
      }
      return;
    }
    const summary = summarizeOutboundMeasurement(carrier, item.value);
    if (summary.status === 'in-progress') pending = true;
    else results[carrier] = summary;
  });
  if (pending && !timedOut) return { status: 'pending', id: job.id };

  await saveRouteGoResults(env, server, results, job.protocol, now);

  let next = null;
  if (job.protocol === 'icmp') {
    // 部分骨干对 ICMP 不回包：已完成但识别不出的运营商改用 TCP:443 再测一次
    const retry = carriers.filter(carrier => results[carrier] && !results[carrier].route);
    const target = resolveOutboundTarget(server);
    if (retry.length > 0 && target && now >= state.backoffUntil) {
      const started = await startMeasurements({ target, carriers: retry, protocol: 'tcp', token, fetchImpl });
      if (started.rateLimited) state.backoffUntil = now + ROUTE_GO_RATE_LIMIT_BACKOFF_MS;
      if (Object.keys(started.measurements).length > 0) {
        next = { id: server.id, protocol: 'tcp', measurements: started.measurements, startedAt: now };
      }
    }
  }

  state.job = next;
  await saveState(env.DB, state);
  return { status: next ? 'retrying' : 'done', id: server.id, results };
}

async function startNextJob(env, state, schedule, { now, token, fetchImpl }) {
  if (now < state.backoffUntil) return { status: 'backoff' };
  if (now - state.lastStartAt < ROUTE_GO_START_GAP_MS) return { status: 'waiting' };
  if (state.nextScanFor === schedule && now < state.nextScanAt) return { status: 'idle' };

  const interval = ROUTE_GO_SCHEDULE_INTERVALS_MS[schedule];
  const servers = await getAllServers(env.DB, true);
  const existing = new Set();
  let pick = null;
  let pickLast = Infinity;
  let nextDue = now + ROUTE_GO_RESCAN_MS;
  for (const server of servers) {
    existing.add(server.id);
    // 节点勾选了「不参与去程定时检测」
    if (isEnabledFlag(server.route_go_schedule_disabled)) continue;
    if (!resolveOutboundTarget(server)) continue;
    if (!(toTime(server.timestamp) > now - ROUTE_GO_STALE_REPORT_MS)) continue;
    const last = state.checked[server.id] || 0;
    const due = last + interval;
    if (due <= now) {
      if (last < pickLast) {
        pick = server;
        pickLast = last;
      }
    } else if (due < nextDue) {
      nextDue = due;
    }
  }
  for (const id of Object.keys(state.checked)) {
    if (!existing.has(id)) delete state.checked[id];
  }

  if (!pick) {
    state.nextScanAt = nextDue;
    state.nextScanFor = schedule;
    await saveState(env.DB, state);
    return { status: 'idle' };
  }

  const started = await startMeasurements({
    target: resolveOutboundTarget(pick),
    carriers: [...ROUTE_CARRIERS],
    protocol: 'icmp',
    token,
    fetchImpl
  });
  const hasMeasurements = Object.keys(started.measurements).length > 0;
  state.lastStartAt = now;
  state.nextScanAt = 0;
  state.nextScanFor = '';
  if (started.rateLimited) state.backoffUntil = now + ROUTE_GO_RATE_LIMIT_BACKOFF_MS;
  // 只因限流而一条都没发起时不记为已检测，冷却后重试这台；其他失败（无探针、token 无效）照常记录，避免卡在同一台
  if (hasMeasurements || !started.rateLimited) state.checked[pick.id] = now;
  state.job = hasMeasurements
    ? { id: pick.id, protocol: 'icmp', measurements: started.measurements, startedAt: now }
    : null;
  await saveState(env.DB, state);
  return { status: hasMeasurements ? 'started' : 'start-failed', id: pick.id };
}

/**
 * 每分钟 cron 调用一次。未开启定时去程检测时直接返回，不读写 D1。
 * @param {object} env
 * @param {object} sys 站点设置
 */
export async function runScheduledRouteGo(env, sys, { now = Date.now(), fetchImpl } = {}) {
  const schedule = normalizeRouteGoSchedule(sys?.route_go_schedule);
  if (!schedule || !env?.DB) return { status: 'disabled' };
  const token = sys?.globalping_token || '';
  const state = await loadState(env.DB);
  const result = state.job
    ? await advanceJob(env, state, { now, token, fetchImpl })
    : await startNextJob(env, state, schedule, { now, token, fetchImpl });
  debug('[RouteGoSchedule]', result.status, result.id || '');
  return result;
}
