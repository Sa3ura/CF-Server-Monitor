export const ROUTE_CARRIERS = Object.freeze(['ct', 'cu', 'cm']);

// 旧数据库可能保留去程列。清理响应对象，不改动数据库中的历史数据。
export function stripLegacyOutboundRoutes(item) {
  if (!item || typeof item !== 'object') return item;
  delete item.route_go_ct;
  delete item.route_go_cu;
  delete item.route_go_cm;
  delete item.route_go_meta;
  delete item.route_go_schedule_disabled;
  return item;
}

export const ROUTE_PRESETS = Object.freeze({
  ct: ['CN2 GIA', 'CN2 GT', '163', 'CTGNet', 'BGP'],
  cu: ['9929', '4837', 'CUG', 'BGP'],
  cm: ['CMIN2', 'CMI', 'BGP']
});

export function normalizeRouteLabel(value) {
  return String(value ?? '')
    .replace(/[<>]/g, '')
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);
}

export function getRouteTier(label) {
  const text = normalizeRouteLabel(label);
  if (!text) return '';
  if (/CN2\s*GIA|\bGIA\b|9929|CMIN2|AS4809|AS9929|AS58807|CTGNet|IEPL|IPLC/i.test(text)) {
    return 'premium';
  }
  if (/CN2\s*GT|\bCN2\b|4837|\bCMI\b|\bCUG\b|AS4837|AS58453|\bBGP\b/i.test(text)) {
    return 'optimized';
  }
  if (/\b163\b|AS4134|普通|绕路|\bNTT\b|\bHE\b|Cogent/i.test(text)) {
    return 'standard';
  }
  return 'default';
}

export function getServerRouteEntry(server = {}, key) {
  const value = normalizeRouteLabel(server?.[`route_${key}`]);
  return value ? { value, tier: getRouteTier(value) } : null;
}

export function extractServerRoutes(server = {}, labels = {}) {
  const result = [];
  for (const key of ROUTE_CARRIERS) {
    const entry = getServerRouteEntry(server, key);
    if (!entry) continue;
    const label = String(labels?.[key] || key.toUpperCase()).trim() || key.toUpperCase();
    result.push({
      key,
      field: `route_${key}`,
      label,
      ...entry
    });
  }
  return result;
}

export function formatRouteSummary(server = {}, labels = {}, { codeStyle = false } = {}) {
  const routes = extractServerRoutes(server, labels);
  if (routes.length === 0) return '';
  return routes
    .map(item => `${item.label} ${codeStyle ? `\`${item.value}\`` : item.value}`)
    .join(' · ');
}

export function detectRouteTypeFromHops(carrier, hopsText) {
  const key = String(carrier || '').trim().toLowerCase();
  if (!ROUTE_CARRIERS.includes(key)) return '';
  const text = String(hopsText || '')
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split(/\r?\n/)
    .filter(line => /^\s*\d+(?:\.\|--|[.:|]?)\s/.test(line))
    .join('\n');

  // Keep the same precedence as public/route-check.sh across all destinations.
  const cn2 = /\bAS4809\b|(?:^|[^\d.])59\.43\.|CN2-BackBone/i.test(text);
  const backbone = /\bAS4134\b|(?:^|[^\d.])202\.97\./i.test(text);
  if (cn2 && backbone) return 'CN2 GT';
  if (cn2) return 'CN2 GIA';
  if (/\bAS9929\b|(?:^|[^\d.])(?:218\.105|210\.51)\./i.test(text)) return '9929';
  if (/\bAS58807\b|(?:^|[^\d.])58\.86\./i.test(text)) return 'CMIN2';
  if (/\bAS23764\b|CTGNet/i.test(text)) return 'CTGNet';
  if (/\bAS4837\b|(?:^|[^\d.])219\.158\./i.test(text)) return '4837';
  if (/\bAS58453\b|(?:^|[^\d.])223\.(?:120|118|119)\./i.test(text)) return 'CMI';
  if (/\bAS10099\b|CUG-BACKBONE/i.test(text)) return 'CUG';
  if (backbone) return '163';
  if (/\bAS9808\b|(?:^|[^\d.])221\.(?:176|183)\./i.test(text)) return 'CMI';
  if (/\bAS4812\b|CHINANET/i.test(text)) return '163';
  return '';
}
