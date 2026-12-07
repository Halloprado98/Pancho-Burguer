// Pancho Artesanal Burguer — sistema completo (loja + painel do dono)
// Node.js + Express + Postgres. Rebuilt from the live Muse storefront data
// (72 products, delivery zones, shop settings) — no Muse source was copied.
require('dotenv').config();
const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const path = require('path');
const crypto = require('crypto');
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
  const s = { whatsapp: '5547988493651', pix_key: '', pix_name: '', shop_lat: '-26.47291', shop_lng: '-48.95569', address: 'R. Bonifácio Valer, 20 — Bananal do Sul, Guaramirim/SC, CEP 89275-090', hours: 'Ter a Dom, a partir das 18h', points_enabled: 'false', points_per_real: '1', points_discount_cents_per_point: '5', points_min_redeem: '100', points_validity_days: '0' };
  for (const r of rows) s[r.key] = r.value;
  return s;
}

// ---------- Google / e-mail / pontos ----------
const appBaseUrl = (req) => (process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
const googleConfigured = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const googleRedirectUri = (req) => process.env.GOOGLE_REDIRECT_URI || `${appBaseUrl(req)}/auth/google/callback`;
const emailConfigured = () => !!(process.env.EMAIL_API_KEY && process.env.EMAIL_FROM);
const normEmail = (e) => String(e || '').trim().toLowerCase();
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normEmail(e));
async function findCustomerByEmail(email) {
  if (!validEmail(email)) return null;
  const { rows } = await pool.query('SELECT * FROM customers WHERE LOWER(email) = $1 ORDER BY id LIMIT 1', [normEmail(email)]);
  return rows[0] || null;
}
function pointsConfig(settings) {
  return {
    enabled: String(settings.points_enabled) === 'true',
    per_real: Math.max(0, Number(settings.points_per_real) || 0),
    discount_cents_per_point: Math.max(0, Math.round(Number(settings.points_discount_cents_per_point) || 0)),
    min_redeem: Math.max(0, Math.round(Number(settings.points_min_redeem) || 0)),
    validity_days: Math.max(0, Math.round(Number(settings.points_validity_days) || 0)),
  };
}
async function pointsBalance(customerId) {
  if (!customerId) return 0;
  const { rows } = await pool.query(
    `SELECT COALESCE(SUM(points),0)::int AS bal FROM points_ledger
      WHERE customer_id=$1 AND (expires_at IS NULL OR expires_at > NOW() OR points < 0)`, [customerId]);
  return Math.max(0, rows[0].bal || 0);
}
async function awardPointsForOrder(order) {
  if (!order.customer_id) return;
  const cfg = pointsConfig(await getSettings());
  if (!cfg.enabled || cfg.per_real <= 0) return;
  const base = Math.max(0, order.subtotal_cents - (order.points_discount_cents || 0));
  const earned = Math.floor((base / 100) * cfg.per_real);
  if (earned <= 0) return;
  const expires = cfg.validity_days > 0 ? new Date(Date.now() + cfg.validity_days * 86400000) : null;
  const { rowCount } = await pool.query(
    `INSERT INTO points_ledger(customer_id, order_id, points, type, note, expires_at)
     VALUES($1,$2,$3,'earn',$4,$5) ON CONFLICT DO NOTHING`,
    [order.customer_id, order.id, earned, `Pontos do pedido #${order.id}`, expires]);
  if (rowCount) await pool.query('UPDATE orders SET points_earned=$2 WHERE id=$1', [order.id, earned]);
}
async function reversePointsForCancel(order) {
  if (!order.customer_id) return;
  if (order.points_redeemed > 0) {
    await pool.query(`INSERT INTO points_ledger(customer_id, order_id, points, type, note)
      VALUES($1,$2,$3,'refund',$4) ON CONFLICT DO NOTHING`,
      [order.customer_id, order.id, order.points_redeemed, `Estorno de pontos do pedido cancelado #${order.id}`]);
  }
  if (order.points_earned > 0) {
    await pool.query(`INSERT INTO points_ledger(customer_id, order_id, points, type, note)
      VALUES($1,$2,$3,'reversal',$4) ON CONFLICT DO NOTHING`,
      [order.customer_id, order.id, -order.points_earned, `Cancelamento dos pontos do pedido #${order.id}`]);
  }
}
async function sendEmail(to, subject, html, text) {
  if (!emailConfigured()) return false;
  const provider = String(process.env.EMAIL_PROVIDER || 'resend').toLowerCase();
  const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 10000);
  try {
    let r;
    if (provider === 'brevo') {
      r = await fetch('https://api.brevo.com/v3/smtp/email', { method: 'POST', signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json', 'api-key': process.env.EMAIL_API_KEY },
        body: JSON.stringify({ sender: { email: process.env.EMAIL_FROM, name: 'Pancho Artesanal Burguer' }, to: [{ email: to }], subject, htmlContent: html, textContent: text }) });
    } else {
      r = await fetch('https://api.resend.com/emails', { method: 'POST', signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.EMAIL_API_KEY}` },
        body: JSON.stringify({ from: process.env.EMAIL_FROM, to: [to], subject, html, text }) });
    }
    if (!r.ok) console.warn('[email] provedor recusou o envio, status', r.status);
    return r.ok;
  } catch (e) { console.warn('[email] falha ao enviar'); return false; }
  finally { clearTimeout(t); }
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
  return `https://wa.me/${canonicalPhone(phone)}?text=${encodeURIComponent(text)}`;
}

// O login é sempre celular cadastrado + senha. Aceitamos o celular com ou
// sem o 55 na busca, mas guardamos novos cadastros no formato 55+DDD+número.
function canonicalPhone(phone) {
  const d = digits(phone);
  if ((d.length === 10 || d.length === 11) && !d.startsWith('55')) return '55' + d;
  return d;
}
function phoneVariants(phone) {
  const d = digits(phone);
  const c = canonicalPhone(phone);
  return [...new Set([d, c, c.startsWith('55') ? c.slice(2) : c].filter(Boolean))];
}
async function findCustomerByPhone(phone) {
  const variants = phoneVariants(phone);
  if (!variants.length) return null;
  const { rows } = await pool.query('SELECT * FROM customers WHERE phone = ANY($1) ORDER BY id LIMIT 1', [variants]);
  return rows[0] || null;
}
function publicCustomer(c) {
  if (!c) return null;
  return {
    id: c.id, name: c.name, phone: c.phone || '', email: c.email || '', google_linked: !!c.google_sub,
    profile_complete: !!(c.phone && c.street && c.number),
    points_balance: c.points_balance ?? null,
    street: c.street, number: c.number,
    neighbourhood: c.neighbourhood, city: c.city, lat: c.lat, lng: c.lng,
    must_change_password: !!c.must_change_password,
  };
}

// Senha temporária simples de digitar (ex.: pancho + 6 dígitos), mas
// aleatória e exclusiva daquela conta — nunca a mesma fixa para todos.
// Guardamos só o hash; vale 30 minutos, uma única vez, e obriga a troca.
const TEMP_PASSWORD_MINUTES = 30;
function generateTempPassword() {
  return 'pancho' + String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}
async function issueTempPassword(customer) {
  const temp = generateTempPassword();
  const hash = await bcrypt.hash(temp, 10);
  const expires = new Date(Date.now() + TEMP_PASSWORD_MINUTES * 60 * 1000);
  await pool.query(
    `UPDATE customers
        SET temp_password_hash = $2, temp_password_expires_at = $3,
            temp_password_used_at = NULL, must_change_password = TRUE,
            password_reset_requested_at = NULL
      WHERE id = $1`,
    [customer.id, hash, expires]
  );
  const message = [
    `Olá, ${customer.name}! Aqui é da Pancho Artesanal Burguer.`,
    '',
    `Sua senha temporária é: ${temp}`,
    '',
    `Entre no site com seu celular cadastrado (${customer.phone}) e essa senha temporária. Ela vale por ${TEMP_PASSWORD_MINUTES} minutos e só pode ser usada uma vez. Ao entrar, crie uma nova senha sua para continuar.`,
  ].join('\n');
  return { temp, expires_at: expires, whatsapp_link: waLink(customer.phone, message), message };
}

// Envio automático futuro (opcional): se um provedor de WhatsApp/SMS for
// contratado, aponte PASSWORD_RESET_WEBHOOK_URL para o serviço/ponte dele.
// Sem essa variável, nada é enviado sozinho — o dono envia pelo wa.me.
async function sendPasswordResetWebhook(customer, issued) {
  const url = process.env.PASSWORD_RESET_WEBHOOK_URL;
  if (!url) return false;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    const headers = { 'Content-Type': 'application/json' };
    if (process.env.PASSWORD_RESET_WEBHOOK_TOKEN) headers.Authorization = `Bearer ${process.env.PASSWORD_RESET_WEBHOOK_TOKEN}`;
    const r = await fetch(url, {
      method: 'POST', headers, signal: ctrl.signal,
      body: JSON.stringify({
        type: 'password_reset', phone: canonicalPhone(customer.phone), name: customer.name,
        temporary_password: issued.temp, expires_at: issued.expires_at, message: issued.message,
      }),
    });
    clearTimeout(t);
    return r.ok;
  } catch (e) {
    console.warn('[password-reset] webhook não respondeu; solicitação fica para o dono enviar.');
    return false;
  }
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
    ...(order.points_discount_cents ? [`Desconto de pontos (${order.points_redeemed} pontos): -${BRL(order.points_discount_cents)}`] : []),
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
  const [products, settings] = await Promise.all([
    pool.query('SELECT id, name, description, price_cents, category, price_from, active, image_key, turbine FROM products WHERE active = TRUE ORDER BY category, name'),
    getSettings(),
  ]);
  res.json({
    products: products.rows,
    whatsapp: settings.whatsapp,
    pix_key: settings.pix_key,
    pix_name: settings.pix_name,
    shop_lat: Number(settings.shop_lat),
    shop_lng: Number(settings.shop_lng),
    address: settings.address,
    hours: settings.hours,
    google_enabled: googleConfigured(),
    email_recovery_enabled: emailConfigured(),
    points: pointsConfig(settings),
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
    return res.json({ fee_cents: null, geocode_failed: geocodeFailed,
      message: geocodeFailed
        ? 'Não encontrei esse endereço no mapa — confira rua, número e cidade e tente de novo.'
        : 'Taxa de entrega a combinar no WhatsApp.' });
  }
  const km = haversineKm(Number(settings.shop_lat), Number(settings.shop_lng), la, lo);
  const zone = matchZone(zones, km);
  res.json({ fee_cents: zone ? zone.fee_cents : null, lat: la, lng: lo });
});

app.get('/api/geocode', async (req, res) => {
  const q = String(req.query.q || '');
  if (!q) return res.status(400).json({ error: 'Informe o endereço.' });
  const g = await geocodeAddress(q);
  res.json(g || { lat: null, lng: null });
});

// ---------- customer auth ----------
app.post('/api/auth/register', async (req, res) => {
  const { name, phone, email, password, street, number, neighbourhood, city, lat, lng } = req.body || {};
  if (!name || !phone || !password || String(password).length < 4) {
    return res.status(400).json({ error: 'Informe nome, celular e uma senha de ao menos 4 dígitos.' });
  }
  if (email && !validEmail(email)) return res.status(400).json({ error: 'Informe um e-mail válido.' });
  if (await findCustomerByPhone(phone)) {
    return res.status(400).json({ error: 'Esse celular já tem cadastro — faça login ou use "Esqueci minha senha".' });
  }
  if (email && await findCustomerByEmail(email)) {
    return res.status(400).json({ error: 'Esse e-mail já tem cadastro — faça login ou recupere a senha.' });
  }
  const hash = await bcrypt.hash(String(password), 10);
  try {
    const { rows } = await pool.query(
      'INSERT INTO customers(name, phone, email, password_hash, street, number, neighbourhood, city, lat, lng) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *',
      [name, canonicalPhone(phone), email ? normEmail(email) : null, hash, street || '', number || '', neighbourhood || '', city || 'Guaramirim', lat ?? null, lng ?? null]
    );
    req.session.customerId = rows[0].id;
    req.session.mustChangePassword = false;
    res.json({ customer: publicCustomer(rows[0]) });
  } catch (e) {
    if (String(e.message).includes('duplicate') || e.code === '23505') {
      return res.status(400).json({ error: 'Esse celular já tem cadastro — faça login.' });
    }
    throw e;
  }
});

app.post('/api/auth/login', async (req, res) => {
  const { phone, email, identifier, password } = req.body || {};
  const idf = String(identifier || email || phone || '').trim();
  const customer = idf.includes('@') ? await findCustomerByEmail(idf) : await findCustomerByPhone(idf);
  if (!customer) return res.status(401).json({ error: 'E-mail/celular ou senha inválidos.' });
  if (!customer.password_hash && !customer.temp_password_hash) {
    return res.status(401).json({ error: 'Essa conta entra com o Google. Use o botão "Entrar com Google".' });
  }
  const given = String(password || '');

  // Primeiro a temporária: se ela conferir, precisa estar válida e sem uso.
  if (customer.temp_password_hash && await bcrypt.compare(given, customer.temp_password_hash)) {
    const expired = !customer.temp_password_expires_at || new Date(customer.temp_password_expires_at) <= new Date();
    if (expired || customer.temp_password_used_at) {
      return res.status(401).json({ error: 'Essa senha temporária expirou ou já foi usada. Solicite uma nova em "Esqueci minha senha".' });
    }
    await pool.query(
      'UPDATE customers SET temp_password_used_at = CURRENT_TIMESTAMP, must_change_password = TRUE WHERE id = $1',
      [customer.id]
    );
    req.session.customerId = customer.id;
    req.session.mustChangePassword = true;
    return res.json({
      customer: publicCustomer({ ...customer, must_change_password: true }),
      must_change_password: true,
      message: 'Você entrou com a senha temporária. Crie uma nova senha para continuar.',
    });
  }

  const ok = await bcrypt.compare(given, customer.password_hash);
  if (!ok) return res.status(401).json({ error: 'E-mail/celular ou senha inválidos.' });
  // Entrou com a senha normal: qualquer temporária pendente deixa de valer.
  if (customer.temp_password_hash || customer.must_change_password) {
    await pool.query(
      `UPDATE customers SET temp_password_hash = NULL, temp_password_expires_at = NULL,
              temp_password_used_at = NULL, must_change_password = FALSE,
              password_reset_requested_at = NULL WHERE id = $1`,
      [customer.id]
    );
    customer.must_change_password = false;
  }
  req.session.customerId = customer.id;
  req.session.mustChangePassword = false;
  res.json({ customer: publicCustomer(customer), must_change_password: false });
});

// "Esqueci minha senha": recuperação automática por e-mail. Resposta sempre
// genérica (não revela se o e-mail existe). Token aleatório guardado só como
// hash SHA-256, 60 minutos, uso único. Sem provedor configurado, nada é
// enviado e a interface avisa que a configuração está pendente.
app.post('/api/auth/forgot-password', async (req, res) => {
  const configured = emailConfigured();
  const generic = {
    ok: true,
    email_recovery_configured: configured,
    message: configured
      ? 'Se esse e-mail estiver cadastrado, você vai receber um link para criar uma nova senha. Confira também a caixa de spam.'
      : 'A recuperação automática por e-mail ainda não está configurada nesta loja. Tente entrar com o Google ou fale com a loja no WhatsApp.',
  };
  try {
    const customer = await findCustomerByEmail((req.body || {}).email || '');
    if (!customer || !configured) return res.json(generic);
    const now = new Date();
    const windowStart = customer.password_reset_window_start ? new Date(customer.password_reset_window_start) : null;
    const inWindow = windowStart && (now - windowStart) < 60 * 60 * 1000;
    const count = inWindow ? Number(customer.password_reset_request_count || 0) : 0;
    if (count >= 3) return res.json(generic);
    await pool.query(
      `UPDATE customers SET password_reset_requested_at = CURRENT_TIMESTAMP,
              password_reset_window_start = $2, password_reset_request_count = $3 WHERE id = $1`,
      [customer.id, inWindow ? windowStart : now, count + 1]);
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    await pool.query('INSERT INTO password_reset_tokens(customer_id, token_hash, expires_at) VALUES($1,$2,$3)',
      [customer.id, tokenHash, new Date(Date.now() + 60 * 60 * 1000)]);
    const link = `${appBaseUrl(req)}/?reset_token=${token}`;
    const sent = await sendEmail(customer.email, 'Pancho Artesanal Burguer — criar nova senha',
      `<p>Olá, ${customer.name}!</p><p>Para criar uma nova senha da sua conta na Pancho Artesanal Burguer, abra o link abaixo. Ele vale por 60 minutos e só pode ser usado uma vez.</p><p><a href="${link}">Criar nova senha</a></p><p>Se você não pediu isso, ignore este e-mail.</p>`,
      `Olá, ${customer.name}! Para criar uma nova senha na Pancho Artesanal Burguer, abra: ${link} (vale por 60 minutos, uma única vez). Se você não pediu isso, ignore este e-mail.`);
    if (!sent) console.warn('[password-reset] e-mail não enviado pelo provedor.');
    return res.json(generic);
  } catch (e) {
    console.warn('[password-reset] falha ao processar solicitação.');
    return res.json(generic);
  }
});

app.post('/api/auth/reset-password', async (req, res) => {
  const { token, new_password, confirm_password } = req.body || {};
  if (!token) return res.status(400).json({ error: 'Link inválido. Solicite um novo em "Esqueci minha senha".' });
  if (!new_password || String(new_password).length < 4) return res.status(400).json({ error: 'Crie uma senha de ao menos 4 dígitos.' });
  if (confirm_password !== undefined && String(confirm_password) !== String(new_password)) {
    return res.status(400).json({ error: 'As senhas não conferem.' });
  }
  const tokenHash = crypto.createHash('sha256').update(String(token)).digest('hex');
  const { rows } = await pool.query(
    'SELECT * FROM password_reset_tokens WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()', [tokenHash]);
  if (!rows.length) return res.status(400).json({ error: 'Esse link expirou ou já foi usado. Solicite um novo em "Esqueci minha senha".' });
  const hash = await bcrypt.hash(String(new_password), 10);
  await pool.query(`UPDATE customers SET password_hash=$2, temp_password_hash=NULL,
      temp_password_expires_at=NULL, temp_password_used_at=NULL, must_change_password=FALSE,
      password_reset_requested_at=NULL WHERE id=$1`, [rows[0].customer_id, hash]);
  await pool.query('UPDATE password_reset_tokens SET used_at = CURRENT_TIMESTAMP WHERE id = $1', [rows[0].id]);
  // Derruba sessões antigas dessa conta.
  await pool.query("DELETE FROM sessions WHERE sess->>'customerId' = $1", [String(rows[0].customer_id)]).catch(() => {});
  res.json({ ok: true, message: 'Senha criada. Agora entre com seu e-mail e a nova senha.' });
});

// ---------- login com Google (OAuth 2.0 / OpenID Connect) ----------
app.get('/auth/google', (req, res) => {
  if (!googleConfigured()) return res.redirect('/?auth=google-not-configured');
  const state = crypto.randomBytes(24).toString('hex');
  const nonce = crypto.randomBytes(24).toString('hex');
  req.session.googleState = state;
  req.session.googleNonce = nonce;
  const q = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: googleRedirectUri(req),
    response_type: 'code',
    scope: 'openid email profile',
    state, nonce,
    prompt: 'select_account',
  });
  res.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${q}`);
});

app.get('/auth/google/callback', async (req, res) => {
  try {
    if (!googleConfigured()) return res.redirect('/?auth=google-not-configured');
    const { code, state } = req.query;
    if (!code || !state || state !== req.session.googleState) return res.redirect('/?auth=google-error');
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code: String(code), client_id: process.env.GOOGLE_CLIENT_ID,
        client_secret: process.env.GOOGLE_CLIENT_SECRET,
        redirect_uri: googleRedirectUri(req), grant_type: 'authorization_code',
      }),
    });
    if (!tokenRes.ok) return res.redirect('/?auth=google-error');
    const tokens = await tokenRes.json();
    // Valida o ID token (audiência, validade, nonce) no endpoint do Google.
    const infoRes = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(tokens.id_token || '')}`);
    if (!infoRes.ok) return res.redirect('/?auth=google-error');
    const info = await infoRes.json();
    if (info.aud !== process.env.GOOGLE_CLIENT_ID) return res.redirect('/?auth=google-error');
    if (req.session.googleNonce && info.nonce !== req.session.googleNonce) return res.redirect('/?auth=google-error');
    if (String(info.email_verified) !== 'true' || !info.email || !info.sub) return res.redirect('/?auth=google-error');
    const email = normEmail(info.email);
    let { rows } = await pool.query('SELECT * FROM customers WHERE google_sub = $1 ORDER BY id LIMIT 1', [info.sub]);
    let customer = rows[0] || await findCustomerByEmail(email);
    if (customer) {
      const upd = await pool.query(
        `UPDATE customers SET google_sub = $2, email = COALESCE(NULLIF(email,''), $3),
                name = CASE WHEN name IS NULL OR name = '' THEN $4 ELSE name END
          WHERE id = $1 RETURNING *`,
        [customer.id, info.sub, email, info.name || email]);
      customer = upd.rows[0];
    } else {
      const ins = await pool.query(
        `INSERT INTO customers(name, phone, email, google_sub, password_hash, street, number, neighbourhood, city)
         VALUES($1, NULL, $2, $3, NULL, '', '', '', 'Guaramirim') RETURNING *`,
        [info.name || email, email, info.sub]);
      customer = ins.rows[0];
    }
    req.session.customerId = customer.id;
    req.session.mustChangePassword = false;
    req.session.googleState = null;
    req.session.googleNonce = null;
    const complete = !!(customer.phone && customer.street && customer.number);
    return res.redirect(complete ? '/?auth=google-ok' : '/?auth=google-complete-profile');
  } catch (e) {
    console.warn('[google] falha no callback');
    return res.redirect('/?auth=google-error');
  }
});

app.post('/api/auth/change-password', async (req, res) => {
  if (!req.session.customerId) return res.status(401).json({ error: 'Faça login.' });
  const { new_password, confirm_password, current_password } = req.body || {};
  if (!new_password || String(new_password).length < 4) {
    return res.status(400).json({ error: 'Crie uma senha de ao menos 4 dígitos.' });
  }
  if (confirm_password !== undefined && String(confirm_password) !== String(new_password)) {
    return res.status(400).json({ error: 'As senhas não conferem — digite a mesma senha nos dois campos.' });
  }
  const { rows } = await pool.query('SELECT * FROM customers WHERE id = $1', [req.session.customerId]);
  if (!rows.length) return res.status(401).json({ error: 'Faça login.' });
  const customer = rows[0];
  const forced = !!customer.must_change_password || !!req.session.mustChangePassword;
  if (!forced) {
    const ok = current_password && await bcrypt.compare(String(current_password), customer.password_hash);
    if (!ok) return res.status(400).json({ error: 'Informe sua senha atual para trocar a senha.' });
  }
  if (customer.temp_password_hash && await bcrypt.compare(String(new_password), customer.temp_password_hash)) {
    return res.status(400).json({ error: 'Crie uma senha diferente da temporária.' });
  }
  const hash = await bcrypt.hash(String(new_password), 10);
  const { rows: updated } = await pool.query(
    `UPDATE customers
        SET password_hash = $2, temp_password_hash = NULL,
            temp_password_expires_at = NULL, temp_password_used_at = NULL,
            must_change_password = FALSE, password_reset_requested_at = NULL
      WHERE id = $1 RETURNING *`,
    [customer.id, hash]
  );
  req.session.mustChangePassword = false;
  res.json({ ok: true, customer: publicCustomer(updated[0]), message: 'Senha trocada. Agora você pode continuar e pedir normalmente.' });
});

app.post('/api/auth/logout', (req, res) => { req.session.customerId = null; req.session.mustChangePassword = false; res.json({ ok: true }); });

app.get('/api/auth/me', async (req, res) => {
  if (!req.session.customerId) return res.json({ customer: null });
  const { rows } = await pool.query('SELECT * FROM customers WHERE id = $1', [req.session.customerId]);
  if (!rows.length) return res.json({ customer: null });
  req.session.mustChangePassword = !!rows[0].must_change_password;
  res.json({ customer: publicCustomer({ ...rows[0], points_balance: await pointsBalance(rows[0].id) }) });
});

app.post('/api/auth/update', async (req, res) => {
  if (!req.session.customerId) return res.status(401).json({ error: 'Faça login para editar seu perfil.' });
  const body = req.body || {};
  // Só o próprio cadastro da sessão pode ser editado — qualquer id vindo
  // do navegador é ignorado.
  const { rows: currentRows } = await pool.query('SELECT * FROM customers WHERE id = $1', [req.session.customerId]);
  if (!currentRows.length) return res.status(401).json({ error: 'Faça login para editar seu perfil.' });
  const current = currentRows[0];
  const clean = (v) => String(v ?? '').trim();
  const name = clean(body.name ?? current.name);
  const phoneRaw = clean(body.phone ?? current.phone);
  const street = clean(body.street ?? current.street);
  const number = clean(body.number ?? current.number);
  const neighbourhood = clean(body.neighbourhood ?? current.neighbourhood);
  const city = clean(body.city ?? current.city) || 'Guaramirim';
  if (!name) return res.status(400).json({ error: 'Informe seu nome.' });
  const phone = canonicalPhone(phoneRaw);
  if (phone.length < 12 || phone.length > 13) {
    return res.status(400).json({ error: 'Informe um celular/WhatsApp válido com DDD.' });
  }
  if (!street || !number || !neighbourhood || !city) {
    return res.status(400).json({ error: 'Informe rua, número, bairro e cidade do endereço.' });
  }
  // E-mail: conta Google não troca pelo site. Conta e-mail/senha pode
  // trocar, com validação e sem duplicar outro cliente. Campo vazio
  // mantém o e-mail atual.
  let email = current.email || null;
  if (body.email !== undefined && clean(body.email)) {
    const wanted = normEmail(body.email);
    if (current.google_sub && wanted !== normEmail(current.email)) {
      return res.status(400).json({ error: 'O e-mail de quem entra com o Google não pode ser trocado por aqui.' });
    }
    if (!validEmail(wanted)) return res.status(400).json({ error: 'Informe um e-mail válido.' });
    email = wanted;
  }
  try {
    const otherPhone = await findCustomerByPhone(phone);
    if (otherPhone && otherPhone.id !== current.id) {
      return res.status(400).json({ error: 'Esse WhatsApp já está cadastrado em outra conta. Confira o número ou faça login com ele.' });
    }
    if (email) {
      const otherEmail = await findCustomerByEmail(email);
      if (otherEmail && otherEmail.id !== current.id) {
        return res.status(400).json({ error: 'Esse e-mail já está cadastrado em outra conta.' });
      }
    }
    const addressChanged = [street, number, neighbourhood, city].join('|').toLowerCase() !==
      [current.street || '', current.number || '', current.neighbourhood || '', current.city || ''].join('|').toLowerCase();
    // Endereço novo invalida as coordenadas antigas, para a taxa ser
    // recalculada pelo endereço novo. Coordenadas novas só são aceitas
    // se vierem explicitamente e forem números válidos.
    let lat = current.lat, lng = current.lng;
    if (addressChanged) { lat = null; lng = null; }
    if (body.lat != null && body.lng != null && Number.isFinite(Number(body.lat)) && Number.isFinite(Number(body.lng))) {
      lat = Number(body.lat); lng = Number(body.lng);
    }
    const { rows } = await pool.query(
      `UPDATE customers SET name = $2, phone = $3, email = $4,
              street = $5, number = $6, neighbourhood = $7, city = $8,
              lat = $9, lng = $10 WHERE id = $1 RETURNING *`,
      [current.id, name, phone, email, street, number, neighbourhood, city, lat, lng]);
    res.json({ ok: true, message: 'Perfil atualizado. O endereço novo vale para os próximos pedidos.',
      customer: publicCustomer({ ...rows[0], points_balance: await pointsBalance(rows[0].id) }) });
  } catch (e) {
    if (e.code === '23505') return res.status(400).json({ error: 'Esse WhatsApp ou e-mail já está cadastrado em outra conta.' });
    throw e;
  }
});

app.get('/api/my-points', async (req, res) => {
  if (!req.session.customerId) return res.status(401).json({ error: 'Faça login.' });
  const settings = await getSettings();
  const { rows } = await pool.query(
    'SELECT id, order_id, points, type, note, expires_at, created_at FROM points_ledger WHERE customer_id=$1 ORDER BY id DESC LIMIT 100',
    [req.session.customerId]);
  res.json({ balance: await pointsBalance(req.session.customerId), history: rows, points: pointsConfig(settings) });
});

app.get('/api/my-orders', async (req, res) => {
  if (!req.session.customerId) return res.status(401).json({ error: 'Faça login.' });
  const { rows } = await pool.query('SELECT * FROM orders WHERE customer_id = $1 ORDER BY id DESC', [req.session.customerId]);
  res.json({ orders: rows.map((o) => ({ ...o, items: JSON.parse(o.items_json) })) });
});

// ---------- orders ----------
async function buildOrder(reqBody, customer) {
  const { items, payment_method, cash_amount_cents, notes, address_text, lat, lng, delivery_type, use_points } = reqBody;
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
  // Pontos: desconto só sobre o subtotal (sem taxa), nunca total negativo.
  let pointsDiscount = 0, pointsRedeemed = 0;
  const cfg = pointsConfig(settings);
  if (use_points && customer && cfg.enabled && cfg.discount_cents_per_point > 0) {
    const balance = await pointsBalance(customer.id);
    const wanted = use_points === true ? balance : Math.max(0, Math.round(Number(use_points) || 0));
    const usable = Math.min(wanted, balance);
    if (usable >= Math.max(1, cfg.min_redeem)) {
      pointsDiscount = Math.min(subtotal, usable * cfg.discount_cents_per_point);
      pointsRedeemed = Math.ceil(pointsDiscount / cfg.discount_cents_per_point);
    }
  }
  const total = subtotal - pointsDiscount + (fee || 0);

  let change = null, cashAmount = null;
  if (payment_method === 'cash') {
    cashAmount = Number(cash_amount_cents);
    if (!cashAmount || cashAmount < total) throw Object.assign(new Error(`O valor em dinheiro (${BRL(cashAmount || 0)}) é menor que o total (${BRL(total)}).`), { status: 400 });
    change = cashAmount - total;
  }
  return { lineItems, subtotal, fee, total, change, cashAmount, la, lo, customer, settings, pointsDiscount, pointsRedeemed };
}

app.post('/api/orders', async (req, res) => {
  try {
    let customer = null;
    if (req.session.customerId) {
      const { rows } = await pool.query('SELECT * FROM customers WHERE id = $1', [req.session.customerId]);
      customer = rows[0] || null;
    }
    if (customer && (customer.must_change_password || req.session.mustChangePassword)) {
      return res.status(403).json({ error: 'Você entrou com a senha temporária. Crie uma nova senha em Minha conta para continuar e fazer o pedido.' });
    }
    const b = req.body || {};
    const name = (customer && customer.name) || b.customer_name;
    const phone = (customer && customer.phone) || digits(b.customer_phone || '');
    if (!name || !phone) return res.status(400).json({ error: 'Informe nome e celular.' });
    const address = b.address_text || (customer ? [customer.street, customer.number, customer.neighbourhood, customer.city].filter(Boolean).join(', ') : '');
    const built = await buildOrder({ ...b, address_text: address, lat: b.lat ?? (customer && customer.lat), lng: b.lng ?? (customer && customer.lng) }, customer);
    const { rows } = await pool.query(
      `INSERT INTO orders(customer_id, customer_name, customer_phone, address_text, lat, lng, items_json, subtotal_cents, delivery_fee_cents, total_cents, payment_method, cash_amount_cents, change_cents, notes, points_discount_cents, points_redeemed)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [customer ? customer.id : null, name, phone, address, built.la, built.lo, JSON.stringify(built.lineItems), built.subtotal, built.fee, built.total, b.payment_method, built.cashAmount, built.change, b.notes || '', built.pointsDiscount, built.pointsRedeemed]
    );
    const orderId = rows[0].id;
    if (customer && built.pointsRedeemed > 0) {
      await pool.query(`INSERT INTO points_ledger(customer_id, order_id, points, type, note)
        VALUES($1,$2,$3,'redeem',$4) ON CONFLICT DO NOTHING`,
        [customer.id, orderId, -built.pointsRedeemed, `Pontos usados no pedido #${orderId}`]);
    }
    await pool.query('INSERT INTO order_events(order_id, status) VALUES($1, $2)', [orderId, 'new']);
    const settings = built.settings;
    res.json({
      order_id: orderId, total_cents: built.total, delivery_fee_cents: built.fee, points_discount_cents: built.pointsDiscount, points_redeemed: built.pointsRedeemed,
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
  <p>Subtotal: ${BRL(o.subtotal_cents)}<br>${o.points_discount_cents ? `Desconto de pontos (${o.points_redeemed} pontos): -${BRL(o.points_discount_cents)}<br>` : ''}Taxa de entrega: ${o.delivery_fee_cents === null ? 'a combinar no WhatsApp' : BRL(o.delivery_fee_cents)}<br><span class="big">TOTAL: ${BRL(o.total_cents)}</span></p>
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
    pool.query(`
      SELECT c.id, c.name, c.phone, c.email, c.google_sub, c.street, c.number, c.neighbourhood, c.city,
             c.lat, c.lng, c.created_at, c.notes, c.promotion_note,
             c.must_change_password, c.password_reset_requested_at,
             COUNT(o.id) FILTER (WHERE o.status <> 'cancelled')::int AS orders_count,
             COALESCE(SUM(o.total_cents) FILTER (WHERE o.status <> 'cancelled'), 0)::int AS total_spent_cents,
             MAX(o.created_at) FILTER (WHERE o.status <> 'cancelled') AS last_order_at,
             GREATEST(0, COALESCE((SELECT SUM(pl.points) FROM points_ledger pl WHERE pl.customer_id = c.id AND (pl.expires_at IS NULL OR pl.expires_at > NOW() OR pl.points < 0)), 0))::int AS points_balance
        FROM customers c
        LEFT JOIN orders o
          ON o.customer_id = c.id
          OR (o.customer_id IS NULL AND o.customer_phone = c.phone)
       GROUP BY c.id
       ORDER BY c.name`),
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
    products: products.rows,
    customers: customers.rows.map((c) => ({
      ...c,
      avg_ticket_cents: c.orders_count ? Math.round(c.total_spent_cents / c.orders_count) : 0,
      password_reset_pending: !!c.password_reset_requested_at,
    })),
    settings, zones,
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
  if (status === 'delivered') await awardPointsForOrder({ ...o, status });
  if (status === 'cancelled') await reversePointsForCancel(o);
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
      built = { ...built, fee: Number(b.manual_fee_cents), total: built.subtotal - (built.pointsDiscount || 0) + Number(b.manual_fee_cents) };
      if (b.payment_method === 'cash' && built.cashAmount < built.total) return res.status(400).json({ error: 'O valor em dinheiro é menor que o total.' });
      if (b.payment_method === 'cash') built = { ...built, change: built.cashAmount - built.total };
    }
    const { rows } = await pool.query(
      `INSERT INTO orders(customer_id, customer_name, customer_phone, address_text, lat, lng, items_json, subtotal_cents, delivery_fee_cents, total_cents, payment_method, cash_amount_cents, change_cents, notes, points_discount_cents, points_redeemed)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [customer ? customer.id : null, name, phone, address, built.la, built.lo, JSON.stringify(built.lineItems), built.subtotal, built.fee, built.total, b.payment_method, built.cashAmount, built.change, b.notes || '', built.pointsDiscount || 0, built.pointsRedeemed || 0]
    );
    if (customer && built.pointsRedeemed > 0) {
      await pool.query(`INSERT INTO points_ledger(customer_id, order_id, points, type, note)
        VALUES($1,$2,$3,'redeem',$4) ON CONFLICT DO NOTHING`,
        [customer.id, rows[0].id, -built.pointsRedeemed, `Pontos usados no pedido #${rows[0].id}`]);
    }
    await pool.query('INSERT INTO order_events(order_id, status) VALUES($1, $2)', [rows[0].id, 'new']);
    res.json({ ok: true, order_id: rows[0].id, total_cents: built.total });
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || 'Não foi possível registrar o pedido.' });
  }
});

app.post('/api/admin/products', requireAdmin, async (req, res) => {
  const { id, name, description, price_cents, category, price_from, active, image_key, turbine } = req.body || {};
  if (!name || price_cents === undefined || !category) return res.status(400).json({ error: 'Informe nome, preço e categoria.' });
  const img = (image_key || '').trim() || null;
  // Foto pode ser URL (https://…) ou data URL (data:image/…) vinda do upload
  // do aparelho, reduzida no navegador e salva no banco. Qualquer outro
  // valor é ignorado para não quebrar o cardápio.
  if (img && !/^https?:\/\//i.test(img) && !/^data:image\/(jpeg|png|webp);base64,/i.test(img)) return res.status(400).json({ error: 'Foto inválida — use o upload do aparelho ou uma URL de imagem (https://…).' });
  if (img && img.length > 400000) return res.status(400).json({ error: 'Foto muito grande — escolha uma foto menor (o navegador reduz para até 800 px).' });
  if (id) {
    const { rows } = await pool.query('UPDATE products SET name=$2, description=$3, price_cents=$4, category=$5, price_from=$6, active=$7, image_key=$8, turbine=$9 WHERE id=$1 RETURNING *', [id, name, description || '', price_cents, category, !!price_from, active !== false, img, !!turbine]);
    if (!rows.length) return res.status(404).json({ error: 'Produto não encontrado.' });
    return res.json({ product: rows[0] });
  }
  const { rows } = await pool.query('INSERT INTO products(name, description, price_cents, category, price_from, active, image_key, turbine) VALUES($1,$2,$3,$4,$5,TRUE,$6,$7) RETURNING *', [name, description || '', price_cents, category, !!price_from, img, !!turbine]);
  res.json({ product: rows[0] });
});

app.delete('/api/admin/products/:id', requireAdmin, async (req, res) => {
  const { rowCount } = await pool.query('DELETE FROM products WHERE id = $1', [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: 'Produto não encontrado.' });
  res.json({ ok: true });
});

// ---- clientes (aba Clientes do dono) ----
app.post('/api/admin/customers', requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    const phone = canonicalPhone(b.phone || '');
    if (!name || phone.length < 12) {
      return res.status(400).json({ error: 'Informe o nome e o WhatsApp do cliente com DDD (ex.: 47 9 8888-8888).' });
    }
    const fields = {
      street: String(b.street || '').trim(), number: String(b.number || '').trim(),
      neighbourhood: String(b.neighbourhood || '').trim(), city: String(b.city || 'Guaramirim').trim() || 'Guaramirim',
      notes: String(b.notes || ''), promotion_note: String(b.promotion_note || ''), email: b.email ? normEmail(b.email) : null,
    };
    const existingByPhone = await findCustomerByPhone(phone);
    if (b.id) {
      const { rows: currentRows } = await pool.query('SELECT * FROM customers WHERE id = $1', [b.id]);
      if (!currentRows.length) return res.status(404).json({ error: 'Cliente não encontrado.' });
      if (existingByPhone && existingByPhone.id !== Number(b.id)) {
        return res.status(400).json({ error: 'Esse WhatsApp já está cadastrado para outro cliente. Confira o número ou edite o cliente existente.' });
      }
      const cur = currentRows[0];
      const addressChanged = ['street', 'number', 'neighbourhood', 'city'].some((k) => String(cur[k] || '') !== fields[k]);
      const { rows } = await pool.query(
        `UPDATE customers
            SET name = $2, phone = $3, email = COALESCE($11, email), street = $4, number = $5,
                neighbourhood = $6, city = $7, notes = $8, promotion_note = $9,
                lat = CASE WHEN $10 THEN NULL ELSE lat END,
                lng = CASE WHEN $10 THEN NULL ELSE lng END
          WHERE id = $1 RETURNING *`,
        [b.id, name, phone, fields.street, fields.number, fields.neighbourhood, fields.city, fields.notes, fields.promotion_note, addressChanged, fields.email]
      );
      const c = rows[0];
      return res.json({ ok: true, customer: { ...publicCustomer(c), notes: c.notes, promotion_note: c.promotion_note, created_at: c.created_at }, message: 'Cliente salvo.' });
    }
    if (existingByPhone) {
      return res.status(400).json({ error: 'Esse WhatsApp já está cadastrado. Busque o cliente na lista e edite o cadastro existente.' });
    }
    // Cliente criado pelo dono entra com senha temporária: a senha normal
    // nasce aleatória e inutilizável, e ele troca no 1º login.
    const dummyHash = await bcrypt.hash(crypto.randomBytes(24).toString('hex'), 10);
    const { rows } = await pool.query(
      `INSERT INTO customers(name, phone, email, password_hash, street, number, neighbourhood, city, notes, promotion_note, must_change_password)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,TRUE) RETURNING *`,
      [name, phone, fields.email, dummyHash, fields.street, fields.number, fields.neighbourhood, fields.city, fields.notes, fields.promotion_note]
    );
    const issued = await issueTempPassword(rows[0]);
    return res.json({
      ok: true,
      customer: { ...publicCustomer(rows[0]), notes: rows[0].notes, promotion_note: rows[0].promotion_note, created_at: rows[0].created_at },
      temp_password_whatsapp_link: issued.whatsapp_link,
      temp_password_expires_at: issued.expires_at,
      message: 'Cliente cadastrado. Envie a senha temporária pelo WhatsApp para ele entrar com o celular cadastrado e criar a senha dele.',
    });
  } catch (e) {
    if (e.code === '23505') return res.status(400).json({ error: 'Esse WhatsApp já está cadastrado para outro cliente.' });
    console.error('[admin customers]', e.message);
    return res.status(500).json({ error: 'Não consegui salvar o cliente.' });
  }
});

app.post('/api/admin/customers/:id/temp-password', requireAdmin, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM customers WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Cliente não encontrado.' });
  const issued = await issueTempPassword(rows[0]);
  // Devolvemos só o link pronto do WhatsApp (a temporária vai dentro da
  // mensagem), sem expor a senha em outro campo/log.
  res.json({
    ok: true,
    whatsapp_link: issued.whatsapp_link,
    expires_at: issued.expires_at,
    message: 'Senha temporária gerada. Abra o WhatsApp do cliente e envie a mensagem pronta. Ela vale por 30 minutos, uma única vez, e ele troca ao entrar.',
  });
});

app.post('/api/admin/customers/:id/points', requireAdmin, async (req, res) => {
  const pts = Math.round(Number((req.body || {}).points) || 0);
  if (!pts) return res.status(400).json({ error: 'Informe quantos pontos adicionar (positivo) ou retirar (negativo).' });
  const { rows } = await pool.query('SELECT * FROM customers WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Cliente não encontrado.' });
  const bal = await pointsBalance(rows[0].id);
  if (bal + pts < 0) return res.status(400).json({ error: `Saldo insuficiente: o cliente tem ${bal} pontos.` });
  await pool.query('INSERT INTO points_ledger(customer_id, points, type, note) VALUES($1,$2,$3,$4)',
    [rows[0].id, pts, 'adjust', String((req.body || {}).note || 'Ajuste manual do dono')]);
  res.json({ ok: true, points_balance: await pointsBalance(rows[0].id) });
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
  const allowed = ['whatsapp', 'pix_key', 'pix_name', 'shop_lat', 'shop_lng', 'address', 'hours', 'points_enabled', 'points_per_real', 'points_discount_cents_per_point', 'points_min_redeem', 'points_validity_days'];
  for (const k of allowed) {
    if (req.body[k] !== undefined) {
      await pool.query('INSERT INTO settings(key, value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value', [k, String(req.body[k])]);
    }
  }
  res.json({ ok: true, settings: await getSettings() });
});

// ---------- pages ----------
app.get('/reset-password', (req, res) => res.redirect(`/?reset_token=${encodeURIComponent(req.query.token || '')}`));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.use((err, req, res, next) => { console.error(err); res.status(500).json({ error: 'Erro interno.' }); });

init().then(async () => {
  // Seed the menu + zones on first boot when the tables are empty
  // (needed both on Render first deploy and for the in-memory local DB).
  await require('./db/seed').seedIfEmpty();
  app.listen(PORT, () => console.log(`Pancho rodando na porta ${PORT}`));
}).catch((e) => { console.error('Falha ao iniciar o banco:', e); process.exit(1); });
