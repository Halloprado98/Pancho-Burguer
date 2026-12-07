// Smoke test: boots the server (in-memory DB), seeds, and exercises the
// main flows: storefront, estimate, register, order (cash + pix), admin
// login, pix block, confirm pix, status change, receipt, zones validation.
const { spawn } = require('child_process');
const assert = require('assert');

const PORT = 3456;
const base = `http://127.0.0.1:${PORT}`;
let cookie = '';

async function req(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (cookie) headers.Cookie = cookie;
  const r = await fetch(base + path, { ...opts, headers });
  const set = r.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {}
  return { status: r.status, json, text };
}

function waitForServer(proc) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server did not start')), 20000);
    proc.stdout.on('data', (d) => { if (String(d).includes('rodando na porta')) { clearTimeout(t); resolve(); } });
    proc.stderr.on('data', (d) => process.stderr.write(d));
  });
}

(async () => {
  const proc = spawn('node', ['server.js'], { cwd: __dirname + '/..', env: { ...process.env, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let failed = null;
  try {
    await waitForServer(proc);
    // The server auto-seeds on boot when the tables are empty.

    let r = await req('/api/storefront');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.products.length, 72, 'expected 72 products, got ' + r.json.products.length);
    assert.strictEqual(r.json.zones, undefined, 'delivery zones must not be exposed to customers');
    assert.strictEqual(r.json.whatsapp, '5547988493651');
    console.log('storefront: 72 products, zones hidden from customers OK');

    r = await req('/api/estimate-delivery', { method: 'POST', body: JSON.stringify({ lat: -26.475, lng: -48.96 }) });
    assert.strictEqual(r.json.fee_cents, 500, 'nearby address should have R$5 fee');
    assert.strictEqual(r.json.zone, undefined, 'estimate must not expose the delivery zone');
    assert.strictEqual(r.json.zone_label, undefined, 'estimate must not expose the delivery zone label');
    assert.strictEqual(r.json.distance_km, undefined, 'estimate must not expose distance to customers');
    console.log('estimate ~0.3km -> R$5 OK');

    // Pomerode: fora da última faixa do exemplo inicial (fecha em 20) -> recusa
    r = await req('/api/estimate-delivery', { method: 'POST', body: JSON.stringify({ lat: -26.740, lng: -49.177 }) });
    assert.strictEqual(r.json.fee_cents, null, 'out of area -> fee null');
    assert.strictEqual(r.json.out_of_area, true, 'out of area flag');
    assert.ok(!('distance_km' in r.json) && !('route_km' in r.json), 'customer must not see distance');
    console.log('estimate Pomerode -> out_of_area OK');

    r = await req('/api/estimate-delivery', { method: 'POST', body: JSON.stringify({}) });
    assert.strictEqual(r.json.fee_cents, null, 'no location -> fee null');
    console.log('estimate no location -> null OK');

    // customer register + cash order with change
    r = await req('/api/auth/register', { method: 'POST', body: JSON.stringify({ name: 'Teste Silva', phone: '47999990000', password: '12345678', street: 'Rua Teste, 10', neighbourhood: 'Bananal do Sul', city: 'Guaramirim', lat: -26.475, lng: -48.96 }) });
    assert.strictEqual(r.status, 200, 'register: ' + JSON.stringify(r.json));
    console.log('register OK');

    const burger = (await req('/api/storefront')).json.products.find((p) => p.name === 'Bacon Burguer');
    r = await req('/api/orders', { method: 'POST', body: JSON.stringify({ items: [{ id: burger.id, qty: 1 }], payment_method: 'cash', cash_amount_cents: 5000, delivery_type: 'delivery' }) });
    assert.strictEqual(r.status, 200, 'cash order: ' + JSON.stringify(r.json));
    assert.strictEqual(r.json.total_cents, 2800 + 500);
    assert.strictEqual(r.json.change_cents, 5000 - 3300);
    console.log('cash order total R$33, change R$17 OK');

    // cash below total must be rejected
    r = await req('/api/orders', { method: 'POST', body: JSON.stringify({ items: [{ id: burger.id, qty: 1 }], payment_method: 'cash', cash_amount_cents: 1000, delivery_type: 'delivery' }) });
    assert.strictEqual(r.status, 400, 'cash below total should be rejected');
    console.log('cash below total rejected OK');

    // pix order: blocked from preparing until confirmed
    r = await req('/api/orders', { method: 'POST', body: JSON.stringify({ items: [{ id: burger.id, qty: 1 }], payment_method: 'pix', delivery_type: 'pickup' }) });
    assert.strictEqual(r.status, 200);
    const pixId = r.json.order_id;
    console.log('pix order #' + pixId + ' OK');

    // admin login (fresh cookie jar)
    cookie = '';
    r = await req('/api/admin/login', { method: 'POST', body: JSON.stringify({ password: 'pancho123' }) });
    assert.strictEqual(r.status, 200, 'admin login: ' + JSON.stringify(r.json));
    console.log('admin login OK');

    r = await req(`/api/admin/orders/${pixId}/status`, { method: 'POST', body: JSON.stringify({ status: 'preparing' }) });
    assert.strictEqual(r.status, 400, 'pix must be blocked before confirm');
    console.log('pix blocked from preparing OK');

    r = await req(`/api/admin/orders/${pixId}/confirm-pix`, { method: 'POST' });
    assert.strictEqual(r.status, 200);
    r = await req(`/api/admin/orders/${pixId}/status`, { method: 'POST', body: JSON.stringify({ status: 'preparing' }) });
    assert.strictEqual(r.status, 200, 'pix allowed after confirm');
    console.log('confirm pix -> preparing OK');

    r = await req(`/api/admin/orders/${pixId}/mark-printed`, { method: 'POST' });
    assert.strictEqual(r.status, 200);
    r = await req(`/receipt/${pixId}`);
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('PAGO COM PIX'), 'receipt should show PAGO COM PIX');
    assert.ok(r.text.includes('Bacon Burguer'));
    console.log('receipt with PAGO COM PIX OK');

    // zones validation: gap must fail
    r = await req('/api/admin/zones', { method: 'POST', body: JSON.stringify({ zones: [{ min_km: 0, max_km: 5, fee_cents: 500 }, { min_km: 7, max_km: 10, fee_cents: 1200 }] }) });
    assert.strictEqual(r.status, 400, 'zone gap should fail');
    console.log('zone gap validation OK');

    // dono muda as faixas e o checkout sincroniza sem restart
    r = await req('/api/admin/zones', { method: 'POST', body: JSON.stringify({ zones: [
      { min_km: 0, max_km: 5, fee_cents: 500 }, { min_km: 5, max_km: 10, fee_cents: 900 },
      { min_km: 10, max_km: 15, fee_cents: 1200 }, { min_km: 15, max_km: 25, fee_cents: 2000 },
      { min_km: 25, max_km: null, fee_cents: 3500 },
    ] }) });
    assert.strictEqual(r.status, 200, 'owner custom zones: ' + JSON.stringify(r.json));
    r = await req('/api/estimate-delivery', { method: 'POST', body: JSON.stringify({ lat: -26.740, lng: -49.177 }) });
    assert.strictEqual(r.json.fee_cents, 3500, 'Pomerode entra quando o dono abre a última faixa');
    assert.strictEqual(r.json.out_of_area, false);
    console.log('owner open-ended zone sync OK');

    // dono fecha em 20 de novo -> acima recusa
    r = await req('/api/admin/zones', { method: 'POST', body: JSON.stringify({ zones: [
      { min_km: 0, max_km: 5, fee_cents: 500 }, { min_km: 5, max_km: 15, fee_cents: 1200 },
      { min_km: 15, max_km: 20, fee_cents: 1700 },
    ] }) });
    assert.strictEqual(r.status, 200);
    r = await req('/api/estimate-delivery', { method: 'POST', body: JSON.stringify({ lat: -26.740, lng: -49.177 }) });
    assert.strictEqual(r.json.fee_cents, null);
    assert.strictEqual(r.json.out_of_area, true);
    console.log('owner closed-at-20 zone sync OK');

    r = await req('/api/admin/data');
    assert.strictEqual(r.status, 200);
    assert.ok(r.json.finance.total_orders >= 2);
    assert.ok(r.json.finance.best_sellers.some((b) => b.name === 'Bacon Burguer'));
    assert.strictEqual(r.json.zones.length, 3, 'owner panel must keep seeing delivery zones (ate 5/15/20 km de rota)');
    console.log('admin finance OK, orders:', r.json.finance.total_orders);

    console.log('SMOKE TEST PASSED');
  } catch (e) {
    failed = e;
    console.error('SMOKE TEST FAILED:', e);
  } finally {
    proc.kill();
    process.exit(failed ? 1 : 0);
  }
})();
