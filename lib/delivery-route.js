// Distância de entrega pela rota de rua (não linha reta).
//
// Ordem de preferência:
// 1. Google Maps Routes API, se GOOGLE_MAPS_API_KEY estiver no Render
//    (conta/faturamento do dono — é o caminho de produção).
// 2. OSRM (OpenStreetMap) sem chave. O servidor público
//    router.project-osrm.org é um demo de uso leve/não comercial, com
//    limite de ~1 requisição/segundo: por isso há cache e fila com
//    espaçamento. Para volume real, aponte OSRM_BASE_URL para um OSRM
//    próprio/comercial ou configure a chave do Google.
//
// Se nenhuma rota responder, devolvemos null: quem chama NÃO inventa taxa
// a partir da linha reta — pede localização/endereço melhor ou deixa a
// taxa "a combinar", como já era o comportamento honesto do sistema.

const DEFAULT_DELIVERY_ZONES = [
  { min_km: 0, max_km: 5, fee_cents: 500 },
  { min_km: 5, max_km: 15, fee_cents: 1200 },
  { min_km: 15, max_km: 20, fee_cents: 1700 },
];
const DEFAULT_MAX_DELIVERY_KM = 20;

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371, toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Faixa pela distância de ROTA. Acima do teto (padrão 20 km) não há faixa:
// a entrega é recusada e oferece-se retirada. Diferente do código antigo,
// que devolvia a última faixa para qualquer distância maior.
function matchDeliveryZone(zones, routeKm, maxKm = DEFAULT_MAX_DELIVERY_KM) {
  const km = Number(routeKm);
  if (!Number.isFinite(km) || km < 0) return null;
  const cap = Number(maxKm);
  if (Number.isFinite(cap) && cap > 0 && km > cap) return null;
  for (const z of zones || []) {
    const min = Number(z.min_km);
    const max = z.max_km === null || z.max_km === undefined ? null : Number(z.max_km);
    // Última faixa fechada inclui o limite (ex.: exatamente 20 km entra).
    if (km >= min && (max === null || km < max || (km === max && km === cap))) return z;
  }
  return null;
}

const routeCache = new Map();
const ROUTE_CACHE_MAX = 500;
const ROUTE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

function cacheKey(from, to, provider) {
  const r = (n) => Number(n).toFixed(4); // ~11 m: junta pedidos do mesmo endereço
  return `${provider}:${r(from.lat)},${r(from.lng)}->${r(to.lat)},${r(to.lng)}`;
}
function cacheGet(key) {
  const hit = routeCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > ROUTE_CACHE_TTL_MS) { routeCache.delete(key); return null; }
  return hit.value;
}
function cacheSet(key, value) {
  if (routeCache.size >= ROUTE_CACHE_MAX) routeCache.delete(routeCache.keys().next().value);
  routeCache.set(key, { at: Date.now(), value });
}

// Fila simples para respeitar ~1 req/s do OSRM público.
let osrmChain = Promise.resolve();
let lastOsrmAt = 0;
function throttledOsrm(fn, minIntervalMs) {
  const run = osrmChain.then(async () => {
    const wait = Math.max(0, lastOsrmAt + minIntervalMs - Date.now());
    if (wait) await new Promise((res) => setTimeout(res, wait));
    lastOsrmAt = Date.now();
    return fn();
  });
  osrmChain = run.catch(() => {});
  return run;
}

async function fetchJson(fetchImpl, url, options, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetchImpl(url, { ...options, signal: ctrl.signal });
    if (!r || !r.ok) return null;
    return await r.json();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function googleRouteKm(from, to, { fetchImpl, apiKey, timeoutMs }) {
  const j = await fetchJson(fetchImpl, 'https://routes.googleapis.com/directions/v2:computeRoutes', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': 'routes.distanceMeters,routes.duration',
    },
    body: JSON.stringify({
      origin: { location: { latLng: { latitude: from.lat, longitude: from.lng } } },
      destination: { location: { latLng: { latitude: to.lat, longitude: to.lng } } },
      travelMode: 'DRIVE',
      routingPreference: 'TRAFFIC_UNAWARE',
      languageCode: 'pt-BR',
      units: 'METRIC',
    }),
  }, timeoutMs);
  const meters = j && j.routes && j.routes[0] && Number(j.routes[0].distanceMeters);
  return Number.isFinite(meters) && meters > 0 ? meters / 1000 : null;
}

async function osrmRouteKm(from, to, { fetchImpl, baseUrl, timeoutMs }) {
  const base = String(baseUrl || 'https://router.project-osrm.org').replace(/\/$/, '');
  const url = `${base}/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=false&alternatives=false&steps=false`;
  const j = await fetchJson(fetchImpl, url, {
    headers: { 'User-Agent': 'PanchoBurguer/1.0 (Pancho Artesanal Burguer - taxa de entrega por rota)' },
  }, timeoutMs);
  if (!j || j.code !== 'Ok' || !j.routes || !j.routes[0]) return null;
  const meters = Number(j.routes[0].distance);
  return Number.isFinite(meters) && meters > 0 ? meters / 1000 : null;
}

// Retorna { km, provider } ou null quando nenhuma rota respondeu.
async function routeDistanceKm(from, to, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const timeoutMs = options.timeoutMs || 6000;
  const googleApiKey = options.googleApiKey !== undefined ? options.googleApiKey : process.env.GOOGLE_MAPS_API_KEY;
  const osrmBaseUrl = options.osrmBaseUrl !== undefined ? options.osrmBaseUrl : process.env.OSRM_BASE_URL;
  const minIntervalMs = options.osrmMinIntervalMs !== undefined ? options.osrmMinIntervalMs : 1100;
  if (!fetchImpl || !from || !to) return null;
  const f = { lat: Number(from.lat), lng: Number(from.lng) };
  const t = { lat: Number(to.lat), lng: Number(to.lng) };
  if (![f.lat, f.lng, t.lat, t.lng].every(Number.isFinite)) return null;

  const providers = [];
  if (googleApiKey) providers.push('google');
  providers.push('osrm');

  for (const provider of providers) {
    const key = cacheKey(f, t, provider);
    const cached = cacheGet(key);
    if (cached !== null) return cached;
    let km = null;
    if (provider === 'google') {
      km = await googleRouteKm(f, t, { fetchImpl, apiKey: googleApiKey, timeoutMs });
    } else {
      km = await throttledOsrm(() => osrmRouteKm(f, t, { fetchImpl, baseUrl: osrmBaseUrl, timeoutMs }), minIntervalMs);
    }
    if (km !== null) {
      const value = { km, provider };
      cacheSet(key, value);
      return value;
    }
  }
  return null;
}

module.exports = {
  DEFAULT_DELIVERY_ZONES,
  DEFAULT_MAX_DELIVERY_KM,
  haversineKm,
  matchDeliveryZone,
  routeDistanceKm,
  _routeCache: routeCache,
};
