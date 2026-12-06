// Pancho Artesanal Burguer — sistema completo (loja + painel do dono)
// Node.js + Express + Postgres. Rebuilt from the live Muse storefront data
// (72 products, delivery zones, shop settings) — no Muse source was copied.
require('dotenv').config();
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const path = require('path');
const { pool, init } = require('./db/db');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'pancho123';
if (!process.env.ADMIN_PASSWORD) {
  console.warn('[security] ADMIN_PASSWORD not set — using demo password "pancho123". Change it in Ajustes / env before go-live.');
}

app.set('trust proxy', 1);
app.use(express.json({ limit: '5mb' })); // 5 MB: fotos de produto vão como data URL (reduzidas no navegador) e ficam salvas no banco, que persiste no plano gratuito — o disco do Render Free não persiste.
app.use(express.urlencoded({ extended: true }));
// Sessões guardadas no Postgres (tabela "sessions"), não na memória:
// o plano gratuito do Render dorme e reinicia o serviço, e o MemoryStore
// padrão do express-session perdia todos os logins a cada reinício.
class PgStore extends session.Store {
  get(sid, cb) {
    pool.query('SELECT sess FROM sessions WHERE sid = $1 AND expire > NOW()', [sid])
      .then(({ rows }) => cb(null, rows.length ? rows[0].sess : null))
      .catch((e) => cb(e));
  }
  set(sid, sess, cb) {
    const expire = new Date(Date.now() + 1000 * 60 * 60 * 24 * 30);
    pool.query(
      'INSERT INTO sessions(sid, sess, expire) VALUES($1, $2, $3) ON CONFLICT(sid) DO UPDATE SET sess = EXCLUDED.sess, expire = EXCLUDED.expire',
      [sid, sess, expire]
    ).then(() => cb(null)).catch((e) => cb(e));
  }
  destroy(sid, cb) {
    pool.query('DELETE FROM sessions WHERE sid = $1', [sid]).then(() => cb(null)).catch((e) => cb(e));
  }
  touch(sid, sess, cb) {
    const expire = new Date(Date.now() + 1000 * 60 * 60 * 24 * 30);
    pool.query('UPDATE sessions SET expire = $1 WHERE sid = $2', [expire, sid]).then(() => cb(null)).catch(() => cb(null));
  }
}
app.use(session({
  store: new PgStore(),
  secret: process.env.SESSION_SECRET || 'pancho-dev-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: { maxAge: 1000 * 60 * 60 * 24 * 30, httpOnly: true, sameSite: 'lax', secure: 'auto' },
}));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- helpers ----------
const BRL = (cents) => (cents / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const digits = (s) => String(s || '').replace(/\D/g, '');

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371, toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

async function getSettings() {
  const { rows } = await pool.query('SELECT key, value FROM settings');
  const s = { whatsapp: '5547988493651', pix_key: '', pix_name: '', shop_lat: '-26.47291', shop_lng: '-48.95569', address: 'R. Bonifácio Valer, 20 — Bananal do Sul, Guaramirim/SC, CEP 89275-090', hours: 'Ter a Dom, a partir das 18h' };
  for (const r of rows) s[r.key] = r.value;
  return s;
}

async function getZones() {
  const { rows } = await pool.query('SELECT id, min_km, max_km, fee_cents FROM delivery_zones ORDER BY min_km ASC');
  return rows.map((z) => ({ id: z.id, min_km: Number(z.min_km), max_km: z.max_km === null ? null : Number(z.max_km), fee_cents: z.fee_cents }));
}

function matchZone(zones, km) {
  for (const z of zones) {
    if (km >= z.min_km && (z.max_km === null || km < z.max_km)) return z;
  }
  return zones.length ? zones[zones.length - 1] : null;
}

function validateZones(zones) {
  if (!Array.isArray(zones) || zones.length === 0) return 'Informe ao menos uma faixa.';
  const sorted = [...zones].sort((a, b) => a.min_km - b.min_km);
  if (Number(sorted[0].min_km) !== 0) return 'A primeira faixa deve começar em 0 km.';
  for (let i = 0; i < sorted.length; i++) {
    const z = sorted[i];
    if (z.max_km !== null && Number(z.max_km) <= Number(z.min_km)) return 'O km máximo deve ser maior que o km mínimo.';
    if (Number(z.fee_cents) < 0) return 'A taxa não pode ser negativa.';
    if (i > 0) {
      const prev = sorted[i - 1];
      if (prev.max_km === null) return 'Só a última faixa pode ser aberta (sem limite).';
      if (Number(z.min_km) !== Number(prev.max_km)) return 'As faixas devem ser contínuas: cada faixa começa onde a anterior termina.';
    }
  }
  return null;
}

function waLink(phone, text) {
  return `https://wa.me/${digits(phone)}?text=${encodeURIComponent(text)}`;
}

const STATUS_LABEL = { new: 'Novo', preparing: 'Em montagem', out: 'Saiu para entrega', delivered: 'Entregue', cancelled: 'Cancelado' };

function orderWhatsAppText(order, settings) {
  const items = JSON.parse(order.items_json).map((i) => `${i.qty}x ${i.name} — ${BRL(i.price_cents * i.qty)}`).join('\n');
  const lines = [
    `Olá, ${order.customer_name}! Aqui é da Pancho Artesanal Burguer.`,
    `Seu pedido #${order.id} está: ${STATUS_LABEL[order.status] || order.status}.`,
    '',
    items,
    `Subtotal: ${BRL(order.subtotal_cents)}`,
    order.delivery_fee_cents === null || order.delivery_fee_cents === undefined
      ? 'Taxa de entrega: a combinar no WhatsApp'
      : `Taxa de entrega: ${BRL(order.delivery_fee_cents)}`,
    `Total: ${BRL(order.total_cents)}`,
  ];
  if (order.payment_method === 'pix') lines.push(order.pix_confirmed ? 'Pagamento: Pix — PAGO COM PIX ✓' : 'Pagamento: Pix (aguardando confirmação)');
  if (order.payment_method === 'cash') lines.push(`Pagamento: dinheiro${order.change_cents ? ` — troco de ${BRL(order.change_cents)}` : ''}`);
  if (order.payment_method === 'card') lines.push('Pagamento: cartão na maquininha');
  return lines.join('\n');
}

function requireAdmin(req, res, next) {
  if (req.session && req.session.admin) return next();
  return res.status(401).json({ error: 'Área do dono — faça login.' });
}

async function geocodeOne(query) {
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&addressdetails=0&q=${encodeURIComponent(query)}`;
    const r = await fetch(url, { headers: { 'User-Agent': 'PanchoBurguer/1.0 (Pancho Artesanal Burguer)' }, signal: ctrl.signal });
    clearTimeout(t);
    if (!r.ok) return null;
    const j = await r.json();
    if (j && j[0]) return { lat: Number(j[0].lat), lng: Number(j[0].lon) };
  } catch (e) { /* best effort — caller decides what to show */ }
  return null;
}
// BUG ANTES: o endereço digitado ganhava sempre ", Guaramirim, SC, Brasil" no
// fim — "R. Luiz Abry, 849, Pomerode" virava "..., Pomerode, Guaramirim, SC",
// o Nominatim não achava nada e a taxa caía para "a combinar no WhatsApp".
// Agora tentamos o endereço como digitado (a cidade que o cliente informou),
// depois com Guaramirim, depois só o endereço + Brasil.
async function geocodeAddress(address) {
  const a = String(address || '').trim();
  if (!a) return null;
  const hasState = /,\s*(SC|Santa Catarina)\b/i.test(a);
  const tries = [];
  tries.push(hasState ? `${a}, Brasil` : `${a}, SC, Brasil`);
  if (!/guaramirim/i.test(a)) tries.push(`${a}, Guaramirim, SC, Brasil`);
  tries.push(`${a}, Brasil`);
  for (const q of tries) {
    const g = await geocodeOne(q);
    if (g) return { ...g, query: q };
  }
  console.warn('[geocode] endereço não encontrado:', a);
  return null;
}

// ---------- storefront API ----------
app.get('/api/storefront', async (req, res) => {
  const [products, zones, settings] = await Promise.all([
    pool.query('SELECT id, name, description, price_cents, category, price_from, active, image_key FROM products WHERE active = TRUE ORDER BY category, name'),
    getZones(),
    getSettings(),
  ]);
  res.json({
    products: products.rows,
    zones,
    whatsapp: settings.whatsapp,
    pix_key: settings.pix_key,
    pix_name: settings.pix_name,
    shop_lat: Number(settings.shop_lat),
    shop_lng: Number(settings.shop_lng),
    address: settings.address,
    hours: settings.hours,
  });
});

app.post('/api/estimate-delivery', async (req, res) => {
  const { lat, lng, address } = req.body || {};
  const settings = await getSettings();
  const zones = await getZones();
  let la = lat != null ? Number(lat) : null;
  let lo = lng != null ? Number(lng) : null;
  let geocodeFailed = false;
  if ((la === null || lo === null) && address) {
    const g = await geocodeAddress(address);
    if (g) { la = g.lat; lo = g.lng; }
    else geocodeFailed = true;
  }
  if (la === null || lo === null || Number.isNaN(la) || Number.isNaN(lo)) {
    return res.json({ distance_km: null, zone: null, fee_cents: null, geocode_failed: geocodeFailed,
      message: geocodeFailed
        ? 'Não encontrei esse endereço no mapa — confira rua, número e cidade e tente de novo.'
        : 'Taxa de entrega a combinar no WhatsApp.' });
  }
  const km = haversineKm(Number(settings.shop_lat), Number(settings.shop_lng), la, lo);
  const zone = matchZone(zones, km);
  res.json({ distance_km: Math.round(km * 10) / 10, zone, zone_label: zone ? `${zone.min_km} a ${zone.max_km === null ? 'sem limite' : zone.max_km + ' km'}` : null, fee_cents: zone ? zone.fee_cents : null, lat: la, lng: lo });
});

app.get('/api/geocode', async (req, res) => {
  const q = String(req.query.q || '');
  if (!q) return res.status(400).json({ error: 'Informe o endereço.' });
  const g = await geocodeAddress(q);
  res.json(g || { lat: null, lng: null });
});

// ---------- customer auth ----------
app.post('/api/auth/register', async (req, res) => {
  const { name, phone, password, street, number, neighbourhood, city, lat, lng } = req.body || {};
  if (!name || !phone || !password || String(password).length < 4) {
    return res.status(400).json({ error: 'Informe nome, celular e uma senha de ao menos 4 dígitos.' });
  }
  const hash = await bcrypt.hash(String(password), 10);
  try {
    const { rows } = await pool.query(
      'INSERT INTO customers(name, phone, password_hash, street, number, neighbourhood, city, lat, lng) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, name, phone, street, number, neighbourhood, city, lat, lng',
      [name, digits(phone), hash, street || '', number || '', neighbourhood || '', city || 'Guaramirim', lat ?? null, lng ?? null]
    );
    req.session.customerId = rows[0].id;
    res.json({ customer: rows[0] });
  } catch (e) {
    if (String(e.message).includes('duplicate') || e.code === '23505') {
      return res.status(400).json({ error: 'Esse celular já tem cadastro — faça login.' });
    }
    throw e;
  }
});

app.post('/api/auth/login', async (req, res) => {
  const { phone, password } = req.body || {};
  const { rows } = await pool.query('SELECT * FROM customers WHERE phone = $1', [digits(phone || '')]);
  if (!rows.length) return res.status(401).json({ error: 'Celular ou senha inválidos.' });
  const ok = await bcrypt.compare(String(password || ''), rows[0].password_hash);
  if (!ok) return res.status(401).json({ error: 'Celular ou senha inválidos.' });
  req.session.customerId = rows[0].id;
  const { password_hash, ...c } = rows[0];
  res.json({ customer: c });
});

app.post('/api/auth/logout', (req, res) => { req.session.customerId = null; res.json({ ok: true }); });

app.get('/api/auth/me', async (req, res) => {
  if (!req.session.customerId) return res.json({ customer: null });
  const { rows } = await pool.query('SELECT id, name, phone, street, number, neighbourhood, city, lat, lng FROM customers WHERE id = $1', [req.session.customerId]);
  res.json({ customer: rows[0] || null });
});

app.post('/api/auth/update', async (req, res) => {
  if (!req.session.customerId) return res.status(401).json({ error: 'Faça login.' });
  const { name, street, number, neighbourhood, city, lat, lng } = req.body || {};
  const { rows } = await pool.query(
    'UPDATE customers SET name = COALESCE($2, name), street = COALESCE($3, street), number = COALESCE($4, number), neighbourhood = COALESCE($5, neighbourhood), city = COALESCE($6, city), lat = $7, lng = $8 WHERE id = $1 RETURNING id, name, phone, street, number, neighbourhood, city, lat, lng',
    [req.session.customerId, name || null, street || null, number || null, neighbourhood || null, city || null, lat ?? null, lng ?? null]
  );
  res.json({ customer: rows[0] });
});

app.get('/api/my-orders', async (req, res) => {
  if (!req.session.customerId) return res.status(401).json({ error: 'Faça login.' });
  const { rows } = await pool.query('SELECT * FROM orders WHERE customer_id = $1 ORDER BY id DESC', [req.session.customerId]);
  res.json({ orders: rows.map((o) => ({ ...o, items: JSON.parse(o.items_json) })) });
});

// ---------- orders ----------
async function buildOrder(reqBody, customer) {
  const { items, payment_method, cash_amount_cents, notes, address_text, lat, lng, delivery_type } = reqBody;
  if (!Array.isArray(items) || items.length === 0) throw Object.assign(new Error('Sacola vazia.'), { status: 400 });
  if (!['pix', 'cash', 'card'].includes(payment_method)) throw Object.assign(new Error('Forma de pagamento inválida.'), { status: 400 });

  const ids = items.map((i) => Number(i.id));
  const { rows } = await pool.query(`SELECT id, name, price_cents FROM products WHERE id = ANY($1) AND active = TRUE`, [ids]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  let subtotal = 0;
  const lineItems = [];
  for (const it of items) {
    const p = byId.get(Number(it.id));
    const qty = Math.max(1, Math.min(99, Number(it.qty) || 1));
    if (!p) throw Object.assign(new Error('Um item da sacola não está mais disponível.'), { status: 400 });
    subtotal += p.price_cents * qty;
    lineItems.push({ id: p.id, name: p.name, price_cents: p.price_cents, qty });
  }

  const settings = await getSettings();
  const zones = await getZones();
  let fee = null, la = lat ?? null, lo = lng ?? null;
  if (delivery_type === 'pickup') {
    fee = 0;
  } else {
    if ((la === null || lo === null) && address_text) {
      const g = await geocodeAddress(address_text);
      if (g) { la = g.lat; lo = g.lng; }
    }
    if (la !== null && lo !== null) {
      const km = haversineKm(Number(settings.shop_lat), Number(settings.shop_lng), Number(la), Number(lo));
      const zone = matchZone(zones, km);
      fee = zone ? zone.fee_cents : null;
    }
    // no location at all -> fee stays null: "a combinar no WhatsApp", never invented
  }
  const total = subtotal + (fee || 0);

  let change = null, cashAmount = null;
  if (payment_method === 'cash') {
    cashAmount = Number(cash_amount_cents);
    if (!cashAmount || cashAmount < total) throw Object.assign(new Error(`O valor em dinheiro (${BRL(cashAmount || 0)}) é menor que o total (${BRL(total)}).`), { status: 400 });
    change = cashAmount - total;
  }
  return { lineItems, subtotal, fee, total, change, cashAmount, la, lo, customer, settings };
}

app.post('/api/orders', async (req, res) => {
  try {
    let customer = null;
    if (req.session.customerId) {
      const { rows } = await pool.query('SELECT * FROM customers WHERE id = $1', [req.session.customerId]);
      customer = rows[0] || null;
    }
    const b = req.body || {};
    const name = (customer && customer.name) || b.customer_name;
    const phone = (customer && customer.phone) || digits(b.customer_phone || '');
    if (!name || !phone) return res.status(400).json({ error: 'Informe nome e celular.' });
    const address = b.address_text || (customer ? [customer.street, customer.number, customer.neighbourhood, customer.city].filter(Boolean).join(', ') : '');
    const built = await buildOrder({ ...b, address_text: address, lat: b.lat ?? (customer && customer.lat), lng: b.lng ?? (customer && customer.lng) }, customer);
    const { rows } = await pool.query(
      `INSERT INTO orders(customer_id, customer_name, customer_phone, address_text, lat, lng, items_json, subtotal_cents, delivery_fee_cents, total_cents, payment_method, cash_amount_cents, change_cents, notes)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [customer ? customer.id : null, name, phone, address, built.la, built.lo, JSON.stringify(built.lineItems), built.subtotal, built.fee, built.total, b.payment_method, built.cashAmount, built.change, b.notes || '']
    );
    const orderId = rows[0].id;
    await pool.query('INSERT INTO order_events(order_id, status) VALUES($1, $2)', [orderId, 'new']);
    const settings = built.settings;
    res.json({
      order_id: orderId, total_cents: built.total, delivery_fee_cents: built.fee,
      change_cents: built.change, pix_key: settings.pix_key, pix_name: settings.pix_name,
      whatsapp_link: waLink(settings.whatsapp, `Olá! Fiz o pedido #${orderId} na Pancho Artesanal Burguer.\nTotal: ${BRL(built.total)}${built.fee === null ? ' + taxa de entrega a combinar' : ''}\nPagamento: ${b.payment_method === 'pix' ? 'Pix' : b.payment_method === 'cash' ? `Dinheiro — vou pagar com ${BRL(built.cashAmount)} (troco de ${BRL(built.change)})` : 'Cartão na maquininha'}`),
    });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || 'Não foi possível registrar o pedido.' });
  }
});

// ---------- thermal receipt (80mm) ----------
app.get('/receipt/:id', async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).send('Pedido não encontrado.');
  const o = rows[0];
  const items = JSON.parse(o.items_json);
  const settings = await getSettings();
  const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const lines = items.map((i) => `<tr><td>${i.qty}x ${esc(i.name)}</td><td class="r">${BRL(i.price_cents * i.qty)}</td></tr>`).join('');
  const payLine = o.payment_method === 'pix'
    ? (o.pix_confirmed ? 'Pix — PAGO COM PIX ✓' : 'Pix — aguardando confirmação')
    : o.payment_method === 'cash'
      ? `Dinheiro — pago com ${BRL(o.cash_amount_cents || 0)} — TROCO: ${BRL(o.change_cents || 0)}`
      : 'Cartão na maquininha';
  res.send(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Comanda #${o.id}</title><style>
    body{font-family:monospace;width:80mm;margin:0 auto;padding:8px;color:#000}
    h1{font-size:15px;text-align:center;margin:4px 0} p,td{font-size:12px}
    table{width:100%;border-collapse:collapse} td{padding:2px 0} .r{text-align:right}
    .big{font-size:14px;font-weight:bold} .center{text-align:center}
    hr{border:none;border-top:1px dashed #000}
    @media print{body{width:80mm}}
  </style></head><body>
  <h1>PANCHO ARTESANAL BURGUER</h1>
  <p class="center">${esc(settings.address)}<br>${esc(settings.hours)} — ${esc(settings.whatsapp)}</p><hr>
  <p class="big">PEDIDO #${o.id} — ${STATUS_LABEL[o.status] || o.status}</p>
  <p>Cliente: ${esc(o.customer_name)} — ${esc(o.customer_phone)}<br>Endereço: ${esc(o.address_text)}${o.notes ? `<br>Obs: ${esc(o.notes)}` : ''}</p><hr>
  <table>${lines}</table><hr>
  <p>Subtotal: ${BRL(o.subtotal_cents)}<br>Taxa de entrega: ${o.delivery_fee_cents === null ? 'a combinar no WhatsApp' : BRL(o.delivery_fee_cents)}<br><span class="big">TOTAL: ${BRL(o.total_cents)}</span></p>
  <p class="big">${payLine}</p>
  <p class="center">${new Date(o.created_at).toLocaleString('pt-BR')}</p>
  <script>window.print();</script>
  </body></html>`);
});

// ---------- admin ----------
app.post('/api/admin/login', (req, res) => {
  const { password } = req.body || {};
  let ok = false;
  if (ADMIN_PASSWORD.startsWith('$2')) ok = bcrypt.compareSync(String(password || ''), ADMIN_PASSWORD);
  else ok = String(password || '') === ADMIN_PASSWORD;
  if (!ok) return res.status(401).json({ error: 'Senha incorreta.' });
  req.session.admin = true;
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => { req.session.admin = null; res.json({ ok: true }); });

app.get('/api/admin/data', requireAdmin, async (req, res) => {
  const monthParam = String(req.query.month || '');
  const [orders, products, customers, settings, zones] = await Promise.all([
    pool.query('SELECT * FROM orders ORDER BY id DESC LIMIT 1000'),
    pool.query('SELECT * FROM products ORDER BY category, name'),
    pool.query('SELECT id, name, phone, street, number, neighbourhood, city, created_at FROM customers ORDER BY name'),
    getSettings(),
    getZones(),
  ]);
  // O faturamento "do mês" nunca apaga o histórico: os pedidos ficam todos no
  // banco e o dono escolhe o mês (?month=AAAA-MM). Sem parâmetro, é o mês atual.
  const now = new Date();
  const todayStr = now.toDateString();
  const selMonth = /^\d{4}-\d{2}$/.test(monthParam) ? monthParam : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const [selYear, selMon] = selMonth.split('-').map(Number);
  const monthsSet = new Set();
  let today = 0, month = 0, monthCount = 0, count = 0, revenue = 0;
  const best = {};
  const bestMonth = {};
  const byPaymentMonth = {};
  for (const o of orders.rows) {
    if (o.status === 'cancelled') continue;
    const d = new Date(o.created_at);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    monthsSet.add(key);
    count++;
    revenue += o.total_cents;
    if (d.toDateString() === todayStr) today += o.total_cents;
    if (key === selMonth) {
      month += o.total_cents;
      monthCount++;
      byPaymentMonth[o.payment_method] = (byPaymentMonth[o.payment_method] || 0) + o.total_cents;
      for (const it of JSON.parse(o.items_json)) bestMonth[it.name] = (bestMonth[it.name] || 0) + it.qty;
    }
    for (const it of JSON.parse(o.items_json)) best[it.name] = (best[it.name] || 0) + it.qty;
  }
  const bestSellers = Object.entries(bestMonth).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, qty]) => ({ name, qty }));
  const byPayment = byPaymentMonth;
  const months = [...monthsSet].sort().reverse();
  const monthLabel = new Date(selYear, selMon - 1, 1).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
  res.json({
    finance: { today_cents: today, month_cents: month, month_label: monthLabel, month_key: selMonth, months, month_orders: monthCount, avg_ticket_cents: monthCount ? Math.round(month / monthCount) : 0, total_orders: count, best_sellers: bestSellers, by_payment: byPayment },
    orders: orders.rows.map((o) => ({ ...o, items: JSON.parse(o.items_json), whatsapp_link: waLink(o.customer_phone, orderWhatsAppText(o, settings)) })),
    products: products.rows, customers: customers.rows, settings, zones,
  });
});

app.post('/api/admin/orders/:id/status', requireAdmin, async (req, res) => {
  const { status } = req.body || {};
  if (!['new', 'preparing', 'out', 'delivered', 'cancelled'].includes(status)) return res.status(400).json({ error: 'Status inválido.' });
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const o = rows[0];
  if (status === 'preparing' && o.payment_method === 'pix' && !o.pix_confirmed) {
    return res.status(400).json({ error: 'Pedido no Pix só vai para preparo depois de "Confirmar Pix recebido".' });
  }
  await pool.query('UPDATE orders SET status = $1 WHERE id = $2', [status, o.id]);
  await pool.query('INSERT INTO order_events(order_id, status) VALUES($1, $2)', [o.id, status]);
  const settings = await getSettings();
  const updated = { ...o, status };
  res.json({ ok: true, whatsapp_link: waLink(o.customer_phone, orderWhatsAppText(updated, settings)) });
});

app.post('/api/admin/orders/:id/confirm-pix', requireAdmin, async (req, res) => {
  const { rows } = await pool.query('UPDATE orders SET pix_confirmed = TRUE WHERE id = $1 RETURNING *', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  res.json({ ok: true, order: rows[0] });
});

app.post('/api/admin/orders/:id/mark-printed', requireAdmin, async (req, res) => {
  const { rows } = await pool.query('UPDATE orders SET printed_at = CURRENT_TIMESTAMP WHERE id = $1 RETURNING printed_at', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  res.json({ ok: true, printed_at: rows[0].printed_at });
});

app.post('/api/admin/orders', requireAdmin, async (req, res) => {
  // Pedido de balcão: cliente já cadastrado (customer_id) ou cadastro rápido.
  try {
    const b = req.body || {};
    let customer = null;
    if (b.customer_id) {
      const { rows } = await pool.query('SELECT * FROM customers WHERE id = $1', [b.customer_id]);
      customer = rows[0] || null;
      if (!customer) return res.status(400).json({ error: 'Cliente não encontrado.' });
    }
    const name = (customer && customer.name) || b.customer_name;
    const phone = (customer && customer.phone) || digits(b.customer_phone || '');
    if (!name || !phone) return res.status(400).json({ error: 'Informe o cliente.' });
    const address = b.address_text || (customer ? [customer.street, customer.number, customer.neighbourhood, customer.city].filter(Boolean).join(', ') : '');
    let built = await buildOrder({ ...b, address_text: address, lat: b.lat ?? (customer && customer.lat), lng: b.lng ?? (customer && customer.lng) }, customer);
    if (built.fee === null && b.manual_fee_cents !== undefined && b.manual_fee_cents !== null) {
      built = { ...built, fee: Number(b.manual_fee_cents), total: built.subtotal + Number(b.manual_fee_cents) };
      if (b.payment_method === 'cash' && built.cashAmount < built.total) return res.status(400).json({ error: 'O valor em dinheiro é menor que o total.' });
      if (b.payment_method === 'cash') built = { ...built, change: built.cashAmount - built.total };
    }
    const { rows } = await pool.query(
      `INSERT INTO orders(customer_id, customer_name, customer_phone, address_text, lat, lng, items_json, subtotal_cents, delivery_fee_cents, total_cents, payment_method, cash_amount_cents, change_cents, notes)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
      [customer ? customer.id : null, name, phone, address, built.la, built.lo, JSON.stringify(built.lineItems), built.subtotal, built.fee, built.total, b.payment_method, built.cashAmount, built.change, b.notes || '']
    );
    await pool.query('INSERT INTO order_events(order_id, status) VALUES($1, $2)', [rows[0].id, 'new']);
    res.json({ ok: true, order_id: rows[0].id, total_cents: built.total });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || 'Não foi possível registrar o pedido.' });
  }
});

app.post('/api/admin/products', requireAdmin, async (req, res) => {
  const { id, name, description, price_cents, category, price_from, active, image_key } = req.body || {};
  if (!name || price_cents === undefined || !category) return res.status(400).json({ error: 'Informe nome, preço e categoria.' });
  const img = (image_key || '').trim() || null;
  // Foto pode ser URL (https://…) ou data URL (data:image/…) vinda do upload
  // do aparelho, reduzida no navegador e salva no banco. Qualquer outro
  // valor é ignorado para não quebrar o cardápio.
  if (img && !/^https?:\/\//i.test(img) && !/^data:image\/(jpeg|png|webp);base64,/i.test(img)) return res.status(400).json({ error: 'Foto inválida — use o upload do aparelho ou uma URL de imagem (https://…).' });
  if (img && img.length > 400000) return res.status(400).json({ error: 'Foto muito grande — escolha uma foto menor (o navegador reduz para até 800 px).' });
  if (id) {
    const { rows } = await pool.query('UPDATE products SET name=$2, description=$3, price_cents=$4, category=$5, price_from=$6, active=$7, image_key=$8 WHERE id=$1 RETURNING *', [id, name, description || '', price_cents, category, !!price_from, active !== false, img]);
    if (!rows.length) return res.status(404).json({ error: 'Produto não encontrado.' });
    return res.json({ product: rows[0] });
  }
  const { rows } = await pool.query('INSERT INTO products(name, description, price_cents, category, price_from, active, image_key) VALUES($1,$2,$3,$4,$5,TRUE,$6) RETURNING *', [name, description || '', price_cents, category, !!price_from, img]);
  res.json({ product: rows[0] });
});

app.delete('/api/admin/products/:id', requireAdmin, async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM products WHERE id = $1', [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'Produto não encontrado.' });
  res.json({ ok: true });
});

app.post('/api/admin/zones', requireAdmin, async (req, res) => {
  const err = validateZones(req.body.zones);
  if (err) return res.status(400).json({ error: err });
  await pool.query('DELETE FROM delivery_zones');
  for (const z of [...req.body.zones].sort((a, b) => a.min_km - b.min_km)) {
    await pool.query('INSERT INTO delivery_zones(min_km, max_km, fee_cents) VALUES($1,$2,$3)', [z.min_km, z.max_km, z.fee_cents]);
  }
  res.json({ ok: true, zones: await getZones() });
});

app.post('/api/admin/settings', requireAdmin, async (req, res) => {
  const allowed = ['whatsapp', 'pix_key', 'pix_name', 'shop_lat', 'shop_lng', 'address', 'hours'];
  for (const k of allowed) {
    if (req.body[k] !== undefined) {
      await pool.query('INSERT INTO settings(key, value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value', [k, String(req.body[k])]);
    }
  }
  res.json({ ok: true, settings: await getSettings() });
});

// ---------- pages ----------
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: 'Erro interno.' }); });

init().then(async () => {
  // Seed the menu + zones on first boot when the tables are empty
  // (needed both on Render first deploy and for the in-memory local DB).
  await require('./db/seed').seedIfEmpty();
  app.listen(PORT, () => console.log(`Pancho rodando na porta ${PORT}`));
}).catch((e) => { console.error('Falha ao iniciar o banco:', e); process.exit(1); });
