import {
  createOutboundMeasurement,
  fetchMeasurement,
  isValidMeasurementId,
  normalizeOutboundCarriers,
  normalizeOutboundProtocol,
  resolveOutboundTarget,
  summarizeOutboundMeasurement
} from '../services/globalping.js';
import { saveRouteGoResults } from '../services/routeGoSchedule.js';
import { getServerDetail } from '../utils/cache.js';
import { createBadRequestResponse, createErrorResponse, createNotFoundResponse, createSuccessResponse } from '../utils/errors.js';
import { normalizeRouteLabel, ROUTE_CARRIERS, ROUTE_GO_META_FIELD, ROUTE_GO_PREFIX } from '../utils/routeType.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function loadServer(env, id) {
  if (!id || !UUID_RE.test(String(id))) {
    return { error: createBadRequestResponse('invalidServerId') };
  }
  const server = await getServerDetail(env.DB, String(id), true);
  if (!server) return { error: createNotFoundResponse('Server not found') };
  return { server };
}

// 发起去程检测：每个运营商一条 Globalping MTR 测量，返回测量 ID 供前端轮询。
export async function handleRouteGoStartAction({ env, sys, data }) {
  const { server, error } = await loadServer(env, data?.id);
  if (error) return error;

  const target = resolveOutboundTarget(server);
  if (!target) return createBadRequestResponse('routeGoNoTarget');

  const carriers = normalizeOutboundCarriers(data?.carriers);
  if (carriers.length === 0) return createBadRequestResponse('invalidCarrier');
  const protocol = normalizeOutboundProtocol(data?.protocol);
  const token = sys?.globalping_token || '';

  const settled = await Promise.allSettled(carriers.map(carrier => (
    createOutboundMeasurement({ target, carrier, protocol, token })
  )));

  const measurements = {};
  const errors = {};
  settled.forEach((item, index) => {
    const carrier = carriers[index];
    if (item.status === 'fulfilled') {
      measurements[carrier] = item.value;
    } else {
      errors[carrier] = String(item.reason?.message || item.reason || 'globalpingRequestFailed');
    }
  });

  if (Object.keys(measurements).length === 0) {
    const firstError = Object.values(errors)[0] || 'globalpingRequestFailed';
    const status = firstError === 'globalpingRateLimited' ? 429 : 400;
    return new Response(JSON.stringify({ error: firstError, code: status, errors }), {
      status,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  return createSuccessResponse({ success: true, protocol, measurements, errors });
}

// 轮询去程检测：全部完成后把能识别的线路写回节点；识别失败的运营商保留原值。
export async function handleRouteGoPollAction({ env, sys, data }) {
  const { server, error } = await loadServer(env, data?.id);
  if (error) return error;

  const input = data?.measurements;
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return createBadRequestResponse('invalidMeasurementId');
  }
  const entries = ROUTE_CARRIERS
    .filter(carrier => Object.prototype.hasOwnProperty.call(input, carrier))
    .map(carrier => [carrier, input[carrier]]);
  if (entries.length === 0 || entries.some(([, id]) => !isValidMeasurementId(id))) {
    return createBadRequestResponse('invalidMeasurementId');
  }

  const protocol = normalizeOutboundProtocol(data?.protocol);
  const token = sys?.globalping_token || '';
  let measurements;
  try {
    measurements = await Promise.all(entries.map(([, id]) => fetchMeasurement({ id, token })));
  } catch (e) {
    return createErrorResponse(e, false);
  }

  const results = {};
  let pending = false;
  entries.forEach(([carrier], index) => {
    const summary = summarizeOutboundMeasurement(carrier, measurements[index]);
    if (summary.status === 'in-progress') pending = true;
    results[carrier] = summary;
  });
  if (pending) return createSuccessResponse({ success: true, done: false });

  const { updates, meta } = await saveRouteGoResults(env, server, results, protocol);

  const routes = {};
  for (const carrier of ROUTE_CARRIERS) {
    const field = `${ROUTE_GO_PREFIX}${carrier}`;
    routes[field] = Object.prototype.hasOwnProperty.call(updates, field)
      ? updates[field]
      : normalizeRouteLabel(server[field]);
  }

  return createSuccessResponse({
    success: true,
    done: true,
    results,
    routes,
    [ROUTE_GO_META_FIELD]: JSON.stringify(meta)
  });
}
