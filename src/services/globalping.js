import { AppError } from '../utils/errors.js';
import { normalizeClientIp } from '../utils/metrics.js';
import { detectOutboundRouteFromHops, ROUTE_CARRIERS } from '../utils/routeType.js';

// 去程检测：借助 Globalping（https://globalping.io）位于国内三网家宽的公共探针，
// 从探针对节点 IP 跑一次 MTR，再按各家国际出口骨干判断线路类型。
// 匿名调用按出口 IP 限流（每小时 250 次），Worker 出口 IP 与其他 Cloudflare 用户共享，
// 因此支持在设置中填写可选的 Globalping token（每小时 500 次，按账号计）。

export const GLOBALPING_API_BASE = 'https://api.globalping.io/v1';
const GLOBALPING_USER_AGENT = 'CF-Server-Monitor (+https://github.com/huilang-me/CF-Server-Monitor)';
const REQUEST_TIMEOUT_MS = 10000;
const MTR_PACKETS = 3;
const TCP_PORT = 443;
const MEASUREMENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// 各运营商家宽常见 ASN：骨干 + 主要省网。只选家宽（eyeball-network）探针，避开机房出口。
export const CARRIER_PROBE_ASNS = Object.freeze({
  ct: Object.freeze([4134, 4812, 4811, 4813, 4816, 58466, 58461, 58519]),
  cu: Object.freeze([4837, 4808, 17621, 17622, 17623, 17816]),
  cm: Object.freeze([9808, 24400, 24444, 24445, 24547, 38019, 56040, 56041, 56042, 56044, 56045, 56046, 56047, 56048])
});

export function normalizeGlobalpingToken(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9_\-.]/g, '').slice(0, 128);
}

export function isValidMeasurementId(value) {
  return typeof value === 'string' && MEASUREMENT_ID_RE.test(value);
}

export function normalizeOutboundProtocol(value) {
  return String(value || '').trim().toLowerCase() === 'tcp' ? 'tcp' : 'icmp';
}

export function normalizeOutboundCarriers(value) {
  const list = Array.isArray(value) ? value : ROUTE_CARRIERS;
  const picked = [];
  for (const item of list) {
    const key = String(item || '').trim().toLowerCase();
    if (ROUTE_CARRIERS.includes(key) && !picked.includes(key)) picked.push(key);
  }
  return picked;
}

// 节点去程检测目标：优先 Agent 上报的公网 IPv4，其次 IPv6。
export function resolveOutboundTarget(server = {}) {
  for (const raw of [server?.last_ipv4, server?.last_ipv6]) {
    const parsed = normalizeClientIp(raw);
    if (parsed?.value) return parsed.value;
  }
  return '';
}

export function buildOutboundMeasurementBody({ target, carrier, protocol = 'icmp', eyeballOnly = true }) {
  const asns = CARRIER_PROBE_ASNS[carrier];
  if (!asns) throw new AppError('invalidCarrier', 400);
  const normalizedProtocol = normalizeOutboundProtocol(protocol);
  const measurementOptions = {
    packets: MTR_PACKETS,
    protocol: normalizedProtocol === 'tcp' ? 'TCP' : 'ICMP'
  };
  if (normalizedProtocol === 'tcp') measurementOptions.port = TCP_PORT;
  if (String(target).includes(':')) measurementOptions.ipVersion = 6;
  return {
    type: 'mtr',
    target,
    limit: 1,
    locations: asns.map(asn => (eyeballOnly ? { asn, tags: ['eyeball-network'] } : { asn })),
    measurementOptions
  };
}

async function globalpingFetch(path, { method = 'GET', body, token, fetchImpl = fetch } = {}) {
  const headers = {
    Accept: 'application/json',
    'User-Agent': GLOBALPING_USER_AGENT
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const normalizedToken = normalizeGlobalpingToken(token);
  if (normalizedToken) headers.Authorization = `Bearer ${normalizedToken}`;

  let response;
  try {
    response = await fetchImpl(`${GLOBALPING_API_BASE}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    });
  } catch (e) {
    throw new AppError(`globalpingRequestFailed: ${e?.message || e}`, 502);
  }

  let json = null;
  try {
    json = await response.json();
  } catch {
    json = null;
  }

  if (response.ok) return json || {};

  const detail = String(json?.error?.message || '').slice(0, 200);
  if (response.status === 429) throw new AppError('globalpingRateLimited', 429);
  if (response.status === 401 || response.status === 403) throw new AppError('globalpingTokenInvalid', 400);
  if (response.status === 422) throw new AppError('globalpingNoProbes', 422);
  if (response.status === 404) throw new AppError('globalpingMeasurementNotFound', 404);
  throw new AppError(`globalpingRequestFailed: ${response.status}${detail ? ` ${detail}` : ''}`, 502);
}

export async function createOutboundMeasurement({ target, carrier, protocol, token, fetchImpl }) {
  let result;
  try {
    result = await globalpingFetch('/measurements', {
      method: 'POST',
      body: buildOutboundMeasurementBody({ target, carrier, protocol }),
      token,
      fetchImpl
    });
  } catch (e) {
    // 家宽探针暂时都不在线时，退而使用同运营商的任意探针。
    if (e?.message !== 'globalpingNoProbes') throw e;
    result = await globalpingFetch('/measurements', {
      method: 'POST',
      body: buildOutboundMeasurementBody({ target, carrier, protocol, eyeballOnly: false }),
      token,
      fetchImpl
    });
  }
  const id = String(result?.id || '');
  if (!isValidMeasurementId(id)) throw new AppError('globalpingRequestFailed: invalid measurement id', 502);
  return id;
}

export async function fetchMeasurement({ id, token, fetchImpl }) {
  if (!isValidMeasurementId(id)) throw new AppError('invalidMeasurementId', 400);
  return globalpingFetch(`/measurements/${id}`, { token, fetchImpl });
}

function pickProbeInfo(probe = {}) {
  const text = (value, max) => String(value ?? '').replace(/[<>\r\n\t]/g, ' ').trim().slice(0, max);
  const asn = Number(probe?.asn);
  return {
    city: text(probe?.city, 48),
    country: text(probe?.country, 4),
    asn: Number.isInteger(asn) && asn > 0 ? asn : 0,
    network: text(probe?.network, 64)
  };
}

/**
 * 把 Globalping 测量结果整理成去程检测结论。
 * @returns {{status: 'in-progress'|'finished'|'failed', route: string, probe: object|null}}
 */
export function summarizeOutboundMeasurement(carrier, measurement) {
  const entry = Array.isArray(measurement?.results) ? measurement.results[0] : null;
  const probe = entry?.probe ? pickProbeInfo(entry.probe) : null;
  if (measurement?.status === 'in-progress' || entry?.result?.status === 'in-progress') {
    return { status: 'in-progress', route: '', probe };
  }
  const result = entry?.result;
  if (!result || result.status !== 'finished' || !Array.isArray(result.hops)) {
    return { status: 'failed', route: '', probe };
  }
  const hops = result.hops.map(hop => ({
    ip: hop?.resolvedAddress || '',
    asns: Array.isArray(hop?.asn) ? hop.asn : [],
    hostname: hop?.resolvedHostname || ''
  }));
  return {
    status: 'finished',
    route: detectOutboundRouteFromHops(carrier, hops),
    probe
  };
}
