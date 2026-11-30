import { addServerColumns } from '../database/updateDatabase.js';
import { clearServersListCache, getServerDetail } from '../utils/cache.js';
import {
  createBadRequestResponse,
  createNotFoundResponse,
  createSuccessResponse,
  createUnauthorizedResponse
} from '../utils/errors.js';
import { normalizeRouteLabel, ROUTE_CARRIERS } from '../utils/routeType.js';

const ROUTE_REPORT_MAX_BYTES = 16 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UTF8_ENCODER = new TextEncoder();

function createPayloadTooLargeResponse() {
  return new Response(JSON.stringify({
    error: 'Payload too large',
    code: 413
  }), {
    status: 413,
    headers: { 'Content-Type': 'application/json' }
  });
}

export async function handleRouteReport(request, env) {
  const rawContentLength = request.headers.get('Content-Length');
  if (rawContentLength !== null) {
    const contentLength = Number(rawContentLength);
    if (Number.isFinite(contentLength) && contentLength > ROUTE_REPORT_MAX_BYTES) {
      return createPayloadTooLargeResponse();
    }
  }

  let rawBody;
  try {
    rawBody = await request.text();
  } catch {
    return createBadRequestResponse('invalidJson');
  }

  if (UTF8_ENCODER.encode(rawBody).byteLength > ROUTE_REPORT_MAX_BYTES) {
    return createPayloadTooLargeResponse();
  }

  let data;
  try {
    data = JSON.parse(rawBody);
  } catch {
    return createBadRequestResponse('invalidJson');
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return createBadRequestResponse('invalidJson');
  }

  if (typeof data.secret !== 'string' || data.secret !== env.API_SECRET) {
    return createUnauthorizedResponse('Invalid secret');
  }

  const id = String(data.id || '').trim();
  if (!id || !UUID_RE.test(id)) {
    return createBadRequestResponse('invalidServerId');
  }

  const server = await getServerDetail(env.DB, id, true);
  if (!server) {
    return createNotFoundResponse('Server not found');
  }

  const updates = {};
  const setClauses = [];
  const bindings = [];

  for (const key of ROUTE_CARRIERS) {
    const field = `route_${key}`;
    if (!Object.prototype.hasOwnProperty.call(data, field)) continue;
    const normalized = normalizeRouteLabel(data[field]);
    updates[field] = normalized;
    setClauses.push(`${field} = ?`);
    bindings.push(normalized);
  }

  if (setClauses.length === 0) {
    return createBadRequestResponse('Missing route fields');
  }

  const sql = `UPDATE servers SET ${setClauses.join(', ')} WHERE id = ?`;
  const runUpdate = () => env.DB.prepare(sql).bind(...bindings, id).run();

  try {
    await runUpdate();
  } catch (e) {
    const message = e?.message || String(e);
    if (/no such column|has no column/i.test(message)) {
      await addServerColumns(env.DB);
      await runUpdate();
    } else {
      throw e;
    }
  }

  clearServersListCache();

  return createSuccessResponse({
    success: true,
    id,
    route_ct: Object.prototype.hasOwnProperty.call(updates, 'route_ct')
      ? updates.route_ct
      : normalizeRouteLabel(server.route_ct),
    route_cu: Object.prototype.hasOwnProperty.call(updates, 'route_cu')
      ? updates.route_cu
      : normalizeRouteLabel(server.route_cu),
    route_cm: Object.prototype.hasOwnProperty.call(updates, 'route_cm')
      ? updates.route_cm
      : normalizeRouteLabel(server.route_cm)
  });
}
