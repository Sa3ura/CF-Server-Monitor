const REMOTE_VERSION_URL = 'https://raw.githubusercontent.com/huilang-me/CF-Server-Monitor/refs/heads/main/version.json';
const AGENT_RELEASE_URL = 'https://api.github.com/repos/huilang-me/cfsm-agent/releases/latest';
// 网页版 releases/latest 会 302 到 /releases/tag/<tag>，不受 GitHub API 匿名限流（每 IP 每小时 60 次）影响，
// Cloudflare 出口 IP 被大量用户共享，API 经常被限流，此时用它兜底。
const AGENT_RELEASE_PAGE_URL = 'https://github.com/huilang-me/cfsm-agent/releases/latest';
const REMOTE_VERSION_TTL = 10 * 60 * 1000;
const REMOTE_VERSION_FAILURE_TTL = 30 * 1000;
const REMOTE_VERSION_FETCH_TIMEOUT_MS = 2000;

let cachedRemoteVersion = null;
let cachedRemoteVersionAt = 0;
let cachedRemoteVersionFailureAt = 0;
let remoteVersionPromise = null;

export async function getRemoteVersion() {
  const now = Date.now();
  if (cachedRemoteVersion && now - cachedRemoteVersionAt < REMOTE_VERSION_TTL) {
    return cachedRemoteVersion;
  }
  if (cachedRemoteVersionFailureAt && now - cachedRemoteVersionFailureAt < REMOTE_VERSION_FAILURE_TTL) {
    return cachedRemoteVersion;
  }
  if (remoteVersionPromise) {
    return remoteVersionPromise;
  }

  remoteVersionPromise = fetchRemoteVersion(now).finally(() => {
    remoteVersionPromise = null;
  });

  return remoteVersionPromise;
}

async function fetchRemoteVersion(now) {
  try {
    const [versionRes, releaseRes] = await Promise.allSettled([
      fetchWithTimeout(REMOTE_VERSION_URL, { headers: { Accept: 'application/json' } }),
      fetchWithTimeout(AGENT_RELEASE_URL, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'CF-Server-Monitor' } })
    ]);

    let workers;
    let agent;

    if (versionRes.status === 'fulfilled' && versionRes.value.ok) {
      const data = await versionRes.value.json();
      workers = typeof data.workers === 'string' ? data.workers : '';
    }

    if (releaseRes.status === 'fulfilled' && releaseRes.value.ok) {
      const release = await releaseRes.value.json();
      const tag = typeof release.tag_name === 'string' ? release.tag_name.trim() : '';
      if (tag) {
        agent = tag;
      }
    }

    if (agent === undefined) {
      const tag = await fetchAgentReleaseTagFromRedirect();
      if (tag) {
        agent = tag;
      }
    }

    if (workers === undefined && agent === undefined) {
      cachedRemoteVersionFailureAt = Date.now();
      return cachedRemoteVersion;
    }

    cachedRemoteVersion = {
      workers: workers !== undefined ? workers : (cachedRemoteVersion?.workers || ''),
      agent: agent !== undefined ? agent : (cachedRemoteVersion?.agent || '')
    };
    cachedRemoteVersionAt = now;
    cachedRemoteVersionFailureAt = 0;
    return cachedRemoteVersion;
  } catch (_) {
    cachedRemoteVersionFailureAt = Date.now();
    return cachedRemoteVersion;
  }
}

export function parseReleaseTagFromLocation(location) {
  const match = String(location || '').match(/\/releases\/tag\/([^/?#]+)\/?(?:[?#].*)?$/);
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]).trim();
  } catch (_) {
    return '';
  }
}

async function fetchAgentReleaseTagFromRedirect() {
  try {
    const res = await fetchWithTimeout(AGENT_RELEASE_PAGE_URL, {
      method: 'HEAD',
      redirect: 'manual',
      headers: { 'User-Agent': 'CF-Server-Monitor' }
    });
    return parseReleaseTagFromLocation(res.headers.get('location'));
  } catch (_) {
    return '';
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = REMOTE_VERSION_FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timeout);
  }
}
