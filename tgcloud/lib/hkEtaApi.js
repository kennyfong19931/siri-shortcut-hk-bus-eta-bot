import { fetch, cache } from 'sdk';

export const BASE_URL = 'https://siri-shortcut-hk-bus-eta.pages.dev';

const ROUTE_CACHE_TTL_SEC = 300; // 5 minutes

export const COMPANY_NAMES = {
  kmb: '九巴',
  ctb: '城巴',
  nwfb: '城巴',
  nlb: '嶼巴',
  gmb: '專線小巴',
  mtr: '港鐵巴士',
  mtr_hr: '港鐵',
  mtr_lr: '輕鐵',
};

export function getCompanyName(code) {
  return COMPANY_NAMES[code] || String(code || '').toUpperCase();
}

/**
 * Normalize user input into the route filename expected by /api/route/{route}.json.
 */
export function normalizeRouteInput(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (/^(mtr_hr|mtr|港鐵|地鐵)$/i.test(trimmed)) {
    return 'mtr_hr';
  }
  return trimmed.toUpperCase().replace(/\s+/g, '');
}

/**
 * Fetch route list & stop metadata from Cloudflare Pages static JSON.
 * Uses volatile sdk `cache` with fallback to live HTTP fetch.
 */
export async function fetchRoute(routeNo) {
  const normalized = normalizeRouteInput(routeNo);
  if (!normalized) return null;

  const cacheKey = `route:${normalized}`;
  try {
    const cached = await cache.get(cacheKey);
    if (Array.isArray(cached) && cached.length > 0) {
      return cached;
    }
  } catch (err) {
    console.warn('cache.get failed', err?.message || err);
  }

  const url = `${BASE_URL}/api/route/${encodeURIComponent(normalized)}.json`;
  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
  });

  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    throw new Error(`Route API HTTP ${res.status}`);
  }

  const data = await res.json();
  if (!Array.isArray(data) || data.length === 0) {
    return null;
  }

  // Only cache if payload fits comfortably within the 64KB cache limit
  try {
    const approxSize = JSON.stringify(data).length;
    if (approxSize < 55000) {
      await cache.set(cacheKey, data, { ttl: ROUTE_CACHE_TTL_SEC });
    }
  } catch (err) {
    console.warn('cache.set skipped', err?.message || err);
  }

  return data;
}

/**
 * Fetch live ETA from Cloudflare Pages POST /api/eta.
 * Accepts an array of stop request items:
 *   { company, routeId, stop, routeType?, dir?, route? }
 * Returns an array of ETA arrays aligned with the input order.
 */
export async function fetchEtaBatch(items) {
  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }

  const payload = items.map((item) => ({
    company: item.company === 'nwfb' ? 'ctb' : item.company,
    routeId: item.routeId,
    stop: item.stop,
    routeType: item.routeType,
    dir: item.dir,
    route: item.route,
  }));

  const res = await fetch(`${BASE_URL}/api/eta`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    throw new Error(`ETA API HTTP ${res.status}`);
  }

  const json = await res.json();
  return items.map((_, idx) => (Array.isArray(json[idx]) ? json[idx] : []));
}

/**
 * Convenience wrapper for fetching ETA for a single stop.
 */
export async function fetchSingleEta(item) {
  const [result] = await fetchEtaBatch([item]);
  return result || [];
}

/**
 * Build a readable direction label for a route object from /api/route/{route}.json.
 */
export function formatRouteDirection(routeObj) {
  const companyName = getCompanyName(routeObj.company);
  if (routeObj.company === 'mtr_hr') {
    return `[${companyName}] ${routeObj.route} (${routeObj.orig} ↔ ${routeObj.dest})`;
  }
  const base = `[${companyName}] ${routeObj.route} 往 ${routeObj.dest}`;
  const details = [];
  if (routeObj.orig) details.push(`由 ${routeObj.orig}`);
  if (routeObj.description) details.push(routeObj.description);
  else if (routeObj.company === 'kmb' && routeObj.routeType && routeObj.routeType !== '1') {
    details.push(`特別班次 #${routeObj.routeType}`);
  }
  return details.length > 0 ? `${base} (${details.join(' · ')})` : base;
}

/**
 * Short label for inline keyboard buttons (keeps text compact for mobile).
 */
export function formatDirectionButton(routeObj) {
  const companyName = getCompanyName(routeObj.company);
  if (routeObj.company === 'mtr_hr') {
    return `${routeObj.route} (${routeObj.orig}↔${routeObj.dest})`;
  }
  const tag =
    routeObj.company === 'kmb' && routeObj.routeType && routeObj.routeType !== '1'
      ? ` [特${routeObj.routeType}]`
      : '';
  return `[${companyName}] 往 ${routeObj.dest}${tag}`;
}

/**
 * Format ETA array from /api/eta into readable lines.
 */
export function formatEtaLines(etaArray, company) {
  if (!Array.isArray(etaArray) || etaArray.length === 0) {
    return ['• 未有到站資料'];
  }

  return etaArray.map((eta) => {
    const parts = [];

    if ((company === 'mtr_hr' || company === 'mtr_lr') && eta.platform) {
      parts.push(`[${eta.platform}號月台]`);
    }
    if (company === 'mtr_hr' && eta.dest) {
      parts.push(`往 ${eta.dest}`);
    }

    if (eta.eta !== null && eta.eta !== undefined && !Number.isNaN(Number(eta.eta))) {
      const mins = Math.max(Number(eta.eta), 0);
      parts.push(mins === 0 ? '即將抵達' : `${mins} 分鐘`);
    }

    if (eta.remark) {
      parts.push(`(${eta.remark})`);
    }

    return `• ${parts.join(' ') || '未有資料'}`;
  });
}

/**
 * Format current Hong Kong time (UTC+8) as HH:MM:SS for ETA timestamps.
 */
export function formatHkTime(date = new Date()) {
  const hkMs = date.getTime() + 8 * 60 * 60 * 1000;
  const hk = new Date(hkMs);
  const hh = String(hk.getUTCHours()).padStart(2, '0');
  const mm = String(hk.getUTCMinutes()).padStart(2, '0');
  const ss = String(hk.getUTCSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}
