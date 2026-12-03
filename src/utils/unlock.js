// 流媒体 / AI 解锁检测：前后端共用的服务清单与数据规范化。
// 数据由节点上的 public/unlock-check.sh 检测后上报，存于 servers.unlock_meta（JSON 文本）：
// { at: 毫秒时间戳, v4: { netflix: { s: 'yes', r: 'US' }, ... }, v6: { ... } }

export const UNLOCK_META_FIELD = 'unlock_meta';

export const UNLOCK_SERVICES = [
  { key: 'netflix', label: 'Netflix', short: 'NF' },
  { key: 'disney', label: 'Disney+', short: 'D+' },
  { key: 'youtube', label: 'YouTube Premium', short: 'YT' },
  { key: 'chatgpt', label: 'ChatGPT', short: 'GPT' },
  { key: 'claude', label: 'Claude', short: 'Claude' },
  { key: 'gemini', label: 'Gemini', short: 'Gemini' },
  { key: 'tiktok', label: 'TikTok', short: 'TikTok' }
];

export const UNLOCK_SERVICE_KEYS = UNLOCK_SERVICES.map(service => service.key);

// yes：完整解锁；originals：仅自制剧（Netflix）；web：仅网页版（ChatGPT App 被拦）；
// soon：即将上线（Disney+）；no：不可用；failed：检测失败
export const UNLOCK_STATUSES = ['yes', 'originals', 'web', 'soon', 'no', 'failed'];

export const UNLOCK_STACKS = ['v4', 'v6'];

const REGION_RE = /^[A-Z]{2,3}$/;

function normalizeRegion(value) {
  const region = String(value ?? '').trim().toUpperCase();
  return REGION_RE.test(region) ? region : '';
}

function normalizeEntry(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const status = String(value.s ?? '').trim().toLowerCase();
  if (!UNLOCK_STATUSES.includes(status)) return null;
  return { s: status, r: normalizeRegion(value.r) };
}

function normalizeStack(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const stack = {};
  for (const key of UNLOCK_SERVICE_KEYS) {
    const entry = normalizeEntry(value[key]);
    if (entry) stack[key] = entry;
  }
  return Object.keys(stack).length > 0 ? stack : null;
}

/**
 * 规范化节点上报的 { v4: {...}, v6: {...} }，丢弃未知服务 / 状态。
 * @returns {object|null} 没有任何有效结果时返回 null
 */
export function normalizeUnlockResults(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const results = {};
  for (const stackKey of UNLOCK_STACKS) {
    const stack = normalizeStack(value[stackKey]);
    if (stack) results[stackKey] = stack;
  }
  return Object.keys(results).length > 0 ? results : null;
}

/**
 * 解析存储的 unlock_meta（字符串或对象）。
 * @returns {{at: number, v4?: object, v6?: object}|null}
 */
export function parseUnlockMeta(value) {
  let raw = value;
  if (typeof raw === 'string') {
    if (!raw.trim()) return null;
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  const results = normalizeUnlockResults(raw);
  if (!results) return null;
  const at = Number(raw.at);
  return { at: Number.isFinite(at) && at > 0 ? Math.floor(at) : 0, ...results };
}

export function serializeUnlockMeta(value) {
  const meta = parseUnlockMeta(value);
  return meta ? JSON.stringify(meta) : '';
}

/**
 * 展示用：按服务列出 v4 / v6 的结果，未检测的服务不出现。
 * @returns {Array<{key: string, label: string, short: string, v4: object|null, v6: object|null}>}
 */
export function getUnlockRows(value) {
  const meta = parseUnlockMeta(value);
  if (!meta) return [];
  return UNLOCK_SERVICES
    .map(service => ({
      ...service,
      v4: meta.v4?.[service.key] || null,
      v6: meta.v6?.[service.key] || null
    }))
    .filter(row => row.v4 || row.v6);
}

// 状态好坏程度，用于在 v4 / v6 中挑代表值和配色
const STATUS_RANK = { yes: 0, originals: 1, web: 1, soon: 2, no: 3, failed: 4 };

export function getUnlockStatusTier(status) {
  if (status === 'yes') return 'good';
  if (status === 'originals' || status === 'web' || status === 'soon') return 'partial';
  if (status === 'no') return 'bad';
  return 'unknown';
}

/** v4 / v6 里取较好的一个作为该服务的代表结果 */
export function getBestUnlockEntry(row) {
  const candidates = [row?.v4, row?.v6].filter(Boolean);
  if (candidates.length === 0) return null;
  return candidates.reduce((best, entry) => (
    (STATUS_RANK[entry.s] ?? 9) < (STATUS_RANK[best.s] ?? 9) ? entry : best
  ));
}
