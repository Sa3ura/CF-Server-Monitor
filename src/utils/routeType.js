export const ROUTE_CARRIERS = Object.freeze(['ct', 'cu', 'cm']);

// 去程（国内 → 节点）字段；原有 route_ct/cu/cm 继续表示回程（节点 → 国内）。
export const ROUTE_GO_PREFIX = 'route_go_';
export const ROUTE_GO_META_FIELD = 'route_go_meta';

// 徽章上区分去/回程的默认前缀；前端与通知按语言传入各自的文案。
export const DEFAULT_ROUTE_DIRECTION_LABELS = Object.freeze({ go: 'Out ', back: 'Ret ' });

const ROUTE_TIER_RANK = Object.freeze({ premium: 3, optimized: 2, standard: 1 });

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

function parseRouteGoMeta(raw) {
  if (!raw) return {};
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// 去程检测时所用 Globalping 探针的位置；只有探针结果与当前去程值一致时才返回（手动改过就不再展示）。
export function getRouteGoProbe(server = {}, key) {
  const entry = parseRouteGoMeta(server?.[ROUTE_GO_META_FIELD])?.[key];
  if (!entry || typeof entry !== 'object') return null;
  const current = normalizeRouteLabel(server?.[`${ROUTE_GO_PREFIX}${key}`]);
  if (!current || normalizeRouteLabel(entry.route) !== current) return null;
  return entry;
}

export function formatRouteGoProbe(probe) {
  if (!probe || typeof probe !== 'object') return '';
  const place = [probe.city, probe.country]
    .map(item => String(item || '').trim())
    .filter(Boolean)
    .join(', ');
  const asn = Number(probe.asn) > 0 ? `AS${Number(probe.asn)}` : '';
  return [place, asn].filter(Boolean).join(' ');
}

function pickWorseTier(a, b) {
  if (!a) return b;
  if (!b) return a;
  const rankA = ROUTE_TIER_RANK[a];
  const rankB = ROUTE_TIER_RANK[b];
  if (!rankA) return b;
  if (!rankB) return a;
  return rankA <= rankB ? a : b;
}

// 单个运营商的线路展示：只有回程时与旧版完全一致；去/回程相同只显示一次；不同时用方向前缀拼接。
export function getServerRouteEntry(server = {}, key, directionLabels = DEFAULT_ROUTE_DIRECTION_LABELS) {
  const back = normalizeRouteLabel(server?.[`route_${key}`]);
  const go = normalizeRouteLabel(server?.[`${ROUTE_GO_PREFIX}${key}`]);
  if (!back && !go) return null;
  const goLabel = String(directionLabels?.go ?? DEFAULT_ROUTE_DIRECTION_LABELS.go);
  const backLabel = String(directionLabels?.back ?? DEFAULT_ROUTE_DIRECTION_LABELS.back);
  let value = back;
  if (go && back) {
    value = go === back ? back : `${goLabel}${go} ${backLabel}${back}`;
  } else if (go) {
    value = `${goLabel}${go}`;
  }
  // 只有回程时不加 title，保持旧版展示不变；有去程时说明方向与探针位置。
  const titleParts = [];
  if (go) {
    const probe = formatRouteGoProbe(getRouteGoProbe(server, key));
    titleParts.push(`${goLabel.trim()}: ${go}${probe ? ` (${probe})` : ''}`);
    if (back) titleParts.push(`${backLabel.trim()}: ${back}`);
  }
  return {
    value,
    go,
    back,
    tier: pickWorseTier(getRouteTier(go), getRouteTier(back)),
    title: titleParts.join('\n')
  };
}

export function extractServerRoutes(server = {}, labels = {}, directionLabels = DEFAULT_ROUTE_DIRECTION_LABELS) {
  const result = [];
  for (const key of ROUTE_CARRIERS) {
    const entry = getServerRouteEntry(server, key, directionLabels);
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

export function formatRouteSummary(server = {}, labels = {}, { codeStyle = false, directionLabels = DEFAULT_ROUTE_DIRECTION_LABELS } = {}) {
  const routes = extractServerRoutes(server, labels, directionLabels);
  if (routes.length === 0) return '';
  return routes
    .map(item => `${item.label} ${codeStyle ? `\`${item.value}\`` : item.value}`)
    .join(' · ');
}

export function detectRouteTypeFromHops(carrier, hopsText) {
  const key = String(carrier || '').trim().toLowerCase();
  const text = String(hopsText || '');
  if (!text) return '';

  if (key === 'ct') {
    const has5943 = /\bAS4809\b|59\.43\.|CN2-BackBone/i.test(text);
    const has20297 = /\bAS4134\b|202\.97\./i.test(text);
    const hasCtg = /\bAS23764\b|CTGNet/i.test(text);
    if (has5943 && has20297) return 'CN2 GT';
    if (has5943) return 'CN2 GIA';
    if (hasCtg) return 'CTGNet';
    if (/\bAS9929\b|218\.105\.|210\.51\./i.test(text)) return '9929';
    if (/\bAS58807\b|221\.183\.(?:55|120)\.|58\.86\./i.test(text)) return 'CMIN2';
    if (/\bAS4837\b|219\.158\./i.test(text)) return '4837';
    if (/\bAS58453\b|223\.120\.|223\.118\.|223\.119\./i.test(text)) return 'CMI';
    if (/\bAS10099\b|CUG-BACKBONE/i.test(text)) return 'CUG';
    if (has20297) return '163';
    if (/\bAS4812\b|CHINANET/i.test(text)) return '163';
    return '';
  }

  if (key === 'cu') {
    if (/\bAS9929\b|218\.105\.|210\.51\./i.test(text)) return '9929';
    if (/\bAS4809\b|59\.43\.|CN2-BackBone/i.test(text)) return 'CN2 GIA';
    if (/\bAS58807\b|221\.183\.(?:55|120)\.|58\.86\./i.test(text)) return 'CMIN2';
    if (/\bAS4837\b|219\.158\./i.test(text)) return '4837';
    if (/\bAS58453\b|223\.120\.|223\.118\.|223\.119\./i.test(text)) return 'CMI';
    if (/\bAS10099\b|CUG-BACKBONE/i.test(text)) return 'CUG';
    return '';
  }

  if (key === 'cm') {
    if (/\bAS58807\b|221\.183\.(?:55|120)\.|58\.86\./i.test(text)) return 'CMIN2';
    if (/\bAS4809\b|59\.43\.|CN2-BackBone/i.test(text)) return 'CN2 GIA';
    if (/\bAS9929\b|218\.105\.|210\.51\./i.test(text)) return '9929';
    if (/\bAS58453\b|223\.120\.|223\.118\.|223\.119\./i.test(text)) return 'CMI';
    if (/\bAS4837\b|219\.158\./i.test(text)) return '4837';
    if (/\bAS9808\b|221\.176\.|221\.183\./i.test(text)) return 'CMI';
    return '';
  }

  return '';
}

// ---- 去程（国内探针 → 节点）分类 ----
// 去程从国内宽频发起，探针所在省网的跳点本身就属于 AS4134/AS4837/AS9808，
// 因此不能像回程那样用这些 ASN 判断骨干，只认各家国际出口骨干的 IP 段与专用 ASN。
const OUTBOUND_IP_PREFIXES = Object.freeze({
  cn2: ['59.43.'],
  chinanet163: ['202.97.'],
  ctg: ['69.194.'],
  cu9929: ['218.105.', '210.51.'],
  cu4837: ['219.158.'],
  cmin2: ['221.183.55.', '221.183.120.', '58.86.'],
  cmi: ['223.120.', '223.118.', '223.119.']
});

const OUTBOUND_ASNS = Object.freeze({
  cn2: [4809],
  ctg: [23764],
  cu9929: [9929],
  cug: [10099],
  cmin2: [58807],
  cmi: [58453]
});

function normalizeOutboundHops(hops) {
  if (!Array.isArray(hops)) return [];
  return hops.map(hop => {
    const ip = String(hop?.ip || '').trim();
    const asns = (Array.isArray(hop?.asns) ? hop.asns : [])
      .map(Number)
      .filter(asn => Number.isInteger(asn) && asn > 0);
    const hostname = String(hop?.hostname || '').trim();
    return { ip, asns, hostname };
  }).filter(hop => hop.ip || hop.asns.length > 0 || hop.hostname);
}

function hopsMatch(hops, marker) {
  const prefixes = OUTBOUND_IP_PREFIXES[marker] || [];
  const asns = OUTBOUND_ASNS[marker] || [];
  return hops.some(hop => (
    prefixes.some(prefix => hop.ip.startsWith(prefix)) ||
    asns.some(asn => hop.asns.includes(asn))
  ));
}

/**
 * 根据国内探针到节点的逐跳结果判断去程线路。
 * @param {'ct'|'cu'|'cm'} carrier 探针所属运营商
 * @param {Array<{ip?: string, asns?: number[], hostname?: string}>} hops
 * @returns {string} 线路标签，无法判断时返回空字符串
 */
export function detectOutboundRouteFromHops(carrier, hops) {
  const key = String(carrier || '').trim().toLowerCase();
  const list = normalizeOutboundHops(hops);
  if (list.length === 0) return '';

  if (key === 'ct') {
    const hasCn2 = hopsMatch(list, 'cn2') || list.some(hop => /CN2-BackBone/i.test(hop.hostname));
    const has163 = hopsMatch(list, 'chinanet163');
    if (hasCn2 && has163) return 'CN2 GT';
    if (hasCn2) return 'CN2 GIA';
    if (hopsMatch(list, 'ctg')) return 'CTGNet';
    if (has163) return '163';
    return '';
  }

  if (key === 'cu') {
    if (hopsMatch(list, 'cu9929')) return '9929';
    if (hopsMatch(list, 'cug')) return 'CUG';
    if (hopsMatch(list, 'cu4837')) return '4837';
    return '';
  }

  if (key === 'cm') {
    if (hopsMatch(list, 'cmin2')) return 'CMIN2';
    if (hopsMatch(list, 'cmi')) return 'CMI';
    return '';
  }

  return '';
}
