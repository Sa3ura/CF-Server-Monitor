import { addServerColumns } from '../database/updateDatabase.js';
import { clearServersListCache, getServerDetail } from '../utils/cache.js';
import {
  createBadRequestResponse,
  createNotFoundResponse,
  createSuccessResponse,
  createUnauthorizedResponse
} from '../utils/errors.js';
import { normalizeUnlockResults } from '../utils/unlock.js';

const UNLOCK_REPORT_MAX_BYTES = 16 * 1024;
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

/**
 * POST /api/unlock：接收节点上 unlock-check.sh 的检测结果。
 * 鉴权与 /api/route 相同（id + API_SECRET），整份结果覆盖写入 servers.unlock_meta。
 */
export async function handleUnlockReport(request, env) {
  const rawContentLength = request.headers.get('Content-Length');
  if (rawContentLength !== null) {
    const contentLength = Number(rawContentLength);
    if (Number.isFinite(contentLength) && contentLength > UNLOCK_REPORT_MAX_BYTES) {
      return createPayloadTooLargeResponse();
    }
  }

  let rawBody;
  try {
    rawBody = await request.text();
  } catch {
    return createBadRequestResponse('invalidJson');
  }

  if (UTF8_ENCODER.encode(rawBody).byteLength > UNLOCK_REPORT_MAX_BYTES) {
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

  const results = normalizeUnlockResults(data.unlock);
  if (!results) {
    return createBadRequestResponse('Missing unlock results');
  }

  const server = await getServerDetail(env.DB, id, true);
  if (!server) {
    return createNotFoundResponse('Server not found');
  }

  const meta = { at: Date.now(), ...results };
  const serialized = JSON.stringify(meta);
  const runUpdate = () => env.DB.prepare('UPDATE servers SET unlock_meta = ? WHERE id = ?').bind(serialized, id).run();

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

  return createSuccessResponse({ success: true, id, unlock_meta: meta });
}
