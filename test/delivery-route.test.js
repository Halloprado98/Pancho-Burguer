const test = require('node:test');
const assert = require('node:assert/strict');
const {
  DEFAULT_DELIVERY_ZONES, haversineKm, matchDeliveryZone, routeDistanceKm, _routeCache,
} = require('../lib/delivery-route');

const store = { lat: -26.47291, lng: -48.95569 };

test('faixas padrão até 5 / 15 / 20 km de rota', () => {
  assert.deepEqual(DEFAULT_DELIVERY_ZONES, [
    { min_km: 0, max_km: 5, fee_cents: 500 },
    { min_km: 5, max_km: 15, fee_cents: 1200 },
    { min_km: 15, max_km: 20, fee_cents: 1700 },
  ]);
  assert.equal(matchDeliveryZone(DEFAULT_DELIVERY_ZONES, 4.8).fee_cents, 500);
  assert.equal(matchDeliveryZone(DEFAULT_DELIVERY_ZONES, 5).fee_cents, 1200);
  assert.equal(matchDeliveryZone(DEFAULT_DELIVERY_ZONES, 13.3).fee_cents, 1200);
  assert.equal(matchDeliveryZone(DEFAULT_DELIVERY_ZONES, 18.1).fee_cents, 1700);
  assert.equal(matchDeliveryZone(DEFAULT_DELIVERY_ZONES, 20).fee_cents, 1700);
  assert.equal(matchDeliveryZone(DEFAULT_DELIVERY_ZONES, 20.01), null);
  assert.equal(matchDeliveryZone(DEFAULT_DELIVERY_ZONES, 48.2), null);
});

test('rota maior que a reta muda de faixa (exemplo Jaraguá/Schroeder)', async () => {
  _routeCache.clear();
  // Reta ~4,3 km cairia na faixa de R$5; rota de rua mockada de 8,7 km
  // tem que cair na faixa de R$12.
  const reta = haversineKm(store.lat, store.lng, -26.474, -48.999);
  assert.ok(reta < 5, `reta ${reta}`);
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({ code: 'Ok', routes: [{ distance: 8700, duration: 900 }] }),
  });
  const route = await routeDistanceKm(store, { lat: -26.474, lng: -48.999 },
    { fetchImpl, googleApiKey: '', osrmMinIntervalMs: 0 });
  assert.equal(route.provider, 'osrm');
  assert.equal(route.km, 8.7);
  assert.equal(route.duration_minutes, 15);
  assert.equal(matchDeliveryZone(DEFAULT_DELIVERY_ZONES, route.km).fee_cents, 1200);
});

test('fora da última faixa configurada recusa (exemplo padrão fecha em 20)', async () => {
  _routeCache.clear();
  const fetchImpl = async () => ({
    ok: true,
    json: async () => ({ code: 'Ok', routes: [{ distance: 48200, duration: 3420 }] }),
  });
  const route = await routeDistanceKm(store, { lat: -26.740, lng: -49.177 },
    { fetchImpl, googleApiKey: '', osrmMinIntervalMs: 0 });
  assert.equal(route.km, 48.2);
  assert.equal(matchDeliveryZone(DEFAULT_DELIVERY_ZONES, route.km), null);
});

test('Google Maps tem preferência quando há chave', async () => {
  _routeCache.clear();
  let seenUrl = '', seenHeaders = null;
  const fetchImpl = async (url, options) => {
    seenUrl = url; seenHeaders = options.headers;
    return { ok: true, json: async () => ({ routes: [{ distanceMeters: 13300, duration: '1020s' }] }) };
  };
  const route = await routeDistanceKm(store, { lat: -26.485, lng: -49.071 },
    { fetchImpl, googleApiKey: 'chave-teste', osrmMinIntervalMs: 0 });
  assert.equal(route.provider, 'google');
  assert.equal(route.km, 13.3);
  assert.equal(route.duration_minutes, 17);
  assert.match(seenUrl, /routes\.googleapis\.com/);
  assert.equal(seenHeaders['X-Goog-FieldMask'], 'routes.distanceMeters,routes.duration');
  assert.equal(matchDeliveryZone(DEFAULT_DELIVERY_ZONES, route.km).fee_cents, 1200);
});

test('fallback sem rota não inventa distância', async () => {
  _routeCache.clear();
  const fetchImpl = async () => { throw new Error('rede caiu'); };
  const route = await routeDistanceKm(store, { lat: -26.485, lng: -49.071 },
    { fetchImpl, googleApiKey: '', osrmMinIntervalMs: 0, timeoutMs: 100 });
  assert.equal(route, null);
});

test('cache evita chamada repetida para o mesmo endereço', async () => {
  _routeCache.clear();
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return { ok: true, json: async () => ({ code: 'Ok', routes: [{ distance: 4800, duration: 420 }] }) };
  };
  const a = await routeDistanceKm(store, { lat: -26.474, lng: -48.999 },
    { fetchImpl, googleApiKey: '', osrmMinIntervalMs: 0 });
  const b = await routeDistanceKm(store, { lat: -26.47401, lng: -48.99901 },
    { fetchImpl, googleApiKey: '', osrmMinIntervalMs: 0 });
  assert.equal(a.km, 4.8);
  assert.equal(b.km, 4.8);
  assert.equal(calls, 1);
});

test('dono configura faixas livremente, sem teto fixo de 20 km', () => {
  const custom = [
    { min_km: 0, max_km: 5, fee_cents: 500 },
    { min_km: 5, max_km: 10, fee_cents: 900 },
    { min_km: 10, max_km: 15, fee_cents: 1200 },
    { min_km: 15, max_km: 25, fee_cents: 2000 },
  ];
  assert.equal(matchDeliveryZone(custom, 7).fee_cents, 900);
  assert.equal(matchDeliveryZone(custom, 13.3).fee_cents, 1200);
  assert.equal(matchDeliveryZone(custom, 22).fee_cents, 2000);
  assert.equal(matchDeliveryZone(custom, 25).fee_cents, 2000);
  assert.equal(matchDeliveryZone(custom, 25.01), null);

  const openEnded = [...custom, { min_km: 25, max_km: null, fee_cents: 3500 }];
  assert.equal(matchDeliveryZone(openEnded, 48.2).fee_cents, 3500, 'Pomerode entra se o dono abrir a última faixa');
  assert.equal(matchDeliveryZone(openEnded, 120).fee_cents, 3500);
});
