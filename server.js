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
const { validNewPassword, pointsCashbackPercent, pointsRedemption, loginLockMinutes, verifyMercadoPagoSignature, pixPaymentMatchesOrder, receiptWidthMm, productAvailable, estimatedMinutes, requiredMinOrderCents, toCsv } = require('./lib/pancho-rules');
const { matchDeliveryZone, routeDistanceKm } = require('./lib/delivery-route');
const { INGREDIENT_SEED, INGREDIENT_CATEGORIES, categoryForIngredient, normalizeIngredientCategory, recipeForProduct, monthKeySaoPaulo, coverageDays, suggestedPurchaseQty } = require('./lib/inventory');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'pancho123';
if (!process.env.ADMIN_PASSWORD) {
  console.warn('[security] ADMIN_PASSWORD not set — using demo password "pancho123". Change it in Ajustes / env before go-live.');
}

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'same-origin'); next(); });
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

async function getSettings() {
  const { rows } = await pool.query('SELECT key, value FROM settings');
  const s = { whatsapp: '5547988493651', pix_key: '', pix_name: '', shop_lat: '-26.47291', shop_lng: '-48.95569', address: 'R. Bonifácio Valer, 20 — Bananal do Sul, Guaramirim/SC, CEP 89275-090', hours: 'Ter a Dom, a partir das 18h', points_enabled: 'false', points_per_real: '1', points_discount_cents_per_point: '2', points_min_redeem: '200', points_validity_days: '180', points_max_discount_percent: '10', receipt_width_mm: '80', prep_minutes: '25', min_order_cents: '0', min_order_far_cents: '0', min_order_far_km: '15', shop_point_confirmed: 'false', domain_configured: 'false', hosting_paid: 'false', photos_real_confirmed: 'false', ingredient_stock_enabled: 'false' };
  for (const r of rows) s[r.key] = r.value;
  return s;
}

function todaySaoPaulo() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function operationConfig(settings) {
  return {
    prep_minutes: Math.min(180, Math.max(5, Math.round(Number(settings.prep_minutes) || 25))),
    min_order_cents: Math.max(0, Math.round(Number(settings.min_order_cents) || 0)),
    min_order_far_cents: Math.max(0, Math.round(Number(settings.min_order_far_cents) || 0)),
    min_order_far_km: Math.max(0, Number(settings.min_order_far_km ?? 15) || 0),
  };
}
async function logException(type, { orderId = null, phone = null, details = '' } = {}) {
  try {
    await pool.query('INSERT INTO exception_events(type, order_id, customer_phone, details) VALUES($1,$2,$3,$4)',
      [type, orderId, phone ? digits(phone) : null, String(details || '').slice(0, 500)]);
  } catch (e) { /* relatório nunca derruba o pedido */ }
}
async function releaseReservedStock(lineItems) {
  for (const it of lineItems || []) {
    await pool.query('UPDATE products SET stock_quantity = stock_quantity + $2 WHERE id = $1 AND stock_quantity IS NOT NULL', [it.id, it.qty]).catch(() => {});
  }
}
async function reserveStock(lineItems) {
  const reserved = [];
  const today = todaySaoPaulo();
  for (const it of lineItems || []) {
    const { rows } = await pool.query(
      `UPDATE products SET stock_quantity = CASE WHEN stock_quantity IS NULL THEN NULL ELSE stock_quantity - $2 END
        WHERE id = $1 AND active = TRUE
          AND (sold_out_date IS NULL OR sold_out_date <> $3::date)
          AND (stock_quantity IS NULL OR stock_quantity >= $2)
        RETURNING id, name`,
      [it.id, it.qty, today]);
    if (!rows.length) {
      await releaseReservedStock(reserved);
      throw Object.assign(new Error(`“${it.name}” está esgotado/indisponível agora. Tire esse item da sacola e tente de novo.`),
        { status: 400, code: 'unavailable', product_name: it.name });
    }
    reserved.push(it);
  }
}
async function restoreStockForOrder(order) {
  if (!order || order.stock_restored) return;
  let items = [];
  try { items = JSON.parse(order.items_json || '[]'); } catch (e) { items = []; }
  await releaseReservedStock(items);
  await pool.query('UPDATE orders SET stock_restored = TRUE WHERE id = $1', [order.id]).catch(() => {});
}

// ---------- estoque de insumos / gestão ----------
// Baixa só quando o controle está ativado pelo dono E o insumo tem saldo
// lançado (current_stock NOT NULL). Sem saldo inicial, nada baixa e nenhum
// alerta falso aparece. A baixa é idempotente por pedido+insumo.
async function ensureIngredientCategoriesOnce() {
  const flag = await pool.query("SELECT value FROM settings WHERE key = 'ingredient_category_v1'");
  if (flag.rows.length) return;
  const { rows } = await pool.query('SELECT id, name, category FROM ingredients');
  for (const row of rows) {
    const category = normalizeIngredientCategory(
      row.category && row.category !== 'outros' ? row.category : '', row.name);
    if (category !== row.category) {
      await pool.query('UPDATE ingredients SET category = $2 WHERE id = $1', [row.id, category]);
    }
  }
  await pool.query("INSERT INTO settings(key, value) VALUES('ingredient_category_v1','true') ON CONFLICT(key) DO NOTHING");
}

async function seedIngredientsOnce() {
  await ensureIngredientCategoriesOnce();
  const flag = await pool.query("SELECT value FROM settings WHERE key = 'ingredient_seed_v1'");
  if (flag.rows.length) return;
  for (const [name, unit, minStock] of INGREDIENT_SEED) {
    await pool.query(
      `INSERT INTO ingredients(name, unit, current_stock, min_stock, cost_cents_per_unit, supplier, category, active)
       VALUES($1,$2,NULL,$3,0,'',$4,TRUE) ON CONFLICT (LOWER(name)) DO NOTHING`,
      [name, unit, minStock, categoryForIngredient(name)]);
  }
  const [products, ingredients] = await Promise.all([
    pool.query('SELECT id, name, description, category FROM products'),
    pool.query('SELECT id, name FROM ingredients'),
  ]);
  const byName = new Map(ingredients.rows.map((i) => [i.name.toLowerCase(), i.id]));
  for (const product of products.rows) {
    for (const line of recipeForProduct(product)) {
      const ingredientId = byName.get(line.ingredient.toLowerCase());
      if (!ingredientId) continue;
      await pool.query(
        `INSERT INTO product_recipes(product_id, ingredient_id, quantity) VALUES($1,$2,$3)
         ON CONFLICT (product_id, ingredient_id) DO NOTHING`,
        [product.id, ingredientId, line.quantity]);
    }
  }
  await pool.query("INSERT INTO settings(key, value) VALUES('ingredient_seed_v1','true') ON CONFLICT(key) DO NOTHING");
}

async function applyIngredientStockForOrder(order) {
  if (!order || order.status === 'cancelled') return { applied: false };
  if (order.payment_method === 'pix' && !order.pix_confirmed) return { applied: false, reason: 'pix_unpaid' };
  const settings = await getSettings();
  if (String(settings.ingredient_stock_enabled) !== 'true') return { applied: false, reason: 'disabled' };
  let items = [];
  try { items = JSON.parse(order.items_json || '[]'); } catch (e) { items = []; }
  if (!items.length) return { applied: false };
  const client = await pool.connect();
  const shortages = [];
  try {
    await client.query('BEGIN');
    const claim = await client.query(
      `UPDATE orders SET ingredient_stock_applied_at = CURRENT_TIMESTAMP
        WHERE id = $1 AND ingredient_stock_applied_at IS NULL AND status <> 'cancelled'
          AND (payment_method <> 'pix' OR pix_confirmed = TRUE)
        RETURNING *`, [order.id]);
    if (!claim.rows.length) { await client.query('ROLLBACK'); return { applied: false, duplicate: true }; }
    const productIds = items.map((i) => Number(i.id)).filter(Boolean);
    const { rows: recipeRows } = await client.query(
      `SELECT pr.product_id, pr.ingredient_id, pr.quantity, i.name, i.unit,
              i.current_stock, i.min_stock, i.cost_cents_per_unit, i.active
         FROM product_recipes pr JOIN ingredients i ON i.id = pr.ingredient_id
        WHERE pr.product_id = ANY($1) AND i.active = TRUE AND i.current_stock IS NOT NULL
        FOR UPDATE OF i`, [productIds]);
    const qtyByProduct = new Map(items.map((i) => [Number(i.id), Number(i.qty) || 0]));
    const totals = new Map();
    for (const row of recipeRows) {
      const qty = Number(row.quantity) * (qtyByProduct.get(Number(row.product_id)) || 0);
      if (qty <= 0) continue;
      const cur = totals.get(row.ingredient_id) || { ...row, totalQty: 0 };
      cur.totalQty += qty;
      totals.set(row.ingredient_id, cur);
    }
    for (const row of totals.values()) {
      const before = Number(row.current_stock);
      const after = before - row.totalQty;
      const unitCost = Number(row.cost_cents_per_unit) || 0;
      const inserted = await client.query(
        `INSERT INTO stock_movements(ingredient_id, order_id, type, quantity_delta,
           unit_cost_cents, total_cost_cents, note, month_key, idempotency_key)
         VALUES($1,$2,'sale',$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING id`,
        [row.ingredient_id, order.id, -row.totalQty, unitCost,
         Math.round(row.totalQty * unitCost), `Baixa do pedido #${order.id}`,
         monthKeySaoPaulo(), `order:${order.id}:ingredient:${row.ingredient_id}:sale`]);
      if (inserted.rows.length) {
        await client.query(
          'UPDATE ingredients SET current_stock = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1',
          [row.ingredient_id, after]);
        if (after < 0 || after <= Number(row.min_stock || 0)) {
          shortages.push(`${row.name}: ${after} ${row.unit} (mínimo ${row.min_stock} ${row.unit})`);
        }
      }
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
  if (shortages.length) {
    await logException('ingredient_shortage', {
      orderId: order.id, phone: order.customer_phone,
      details: 'Estoque de insumo no mínimo/negativo após o pedido: ' + shortages.join('; '),
    });
  }
  return { applied: true, shortages };
}

async function reverseIngredientStockForOrder(order) {
  if (!order || !order.ingredient_stock_applied_at || order.ingredient_stock_reversed_at) {
    return { reversed: false };
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claim = await client.query(
      `UPDATE orders SET ingredient_stock_reversed_at = CURRENT_TIMESTAMP
        WHERE id = $1 AND ingredient_stock_applied_at IS NOT NULL
          AND ingredient_stock_reversed_at IS NULL RETURNING *`, [order.id]);
    if (!claim.rows.length) { await client.query('ROLLBACK'); return { reversed: false, duplicate: true }; }
    const { rows: sales } = await client.query(
      `SELECT * FROM stock_movements WHERE order_id = $1 AND type = 'sale' FOR UPDATE`, [order.id]);
    for (const sale of sales) {
      const qty = Math.abs(Number(sale.quantity_delta));
      const inserted = await client.query(
        `INSERT INTO stock_movements(ingredient_id, order_id, type, quantity_delta,
           unit_cost_cents, total_cost_cents, note, month_key, idempotency_key)
         VALUES($1,$2,'return',$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING RETURNING id`,
        [sale.ingredient_id, order.id, qty, sale.unit_cost_cents,
         -Math.abs(Number(sale.total_cost_cents) || 0),
         `Devolução do pedido cancelado #${order.id}`, monthKeySaoPaulo(),
         `order:${order.id}:ingredient:${sale.ingredient_id}:return`]);
      if (inserted.rows.length) {
        await client.query(
          `UPDATE ingredients SET current_stock = current_stock + $2, updated_at = CURRENT_TIMESTAMP
            WHERE id = $1 AND current_stock IS NOT NULL`,
          [sale.ingredient_id, qty]);
      }
    }
    await client.query('COMMIT');
    return { reversed: true };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally { client.release(); }
}

// ---------- Google / e-mail / pontos ----------
const appBaseUrl = (req) => (process.env.APP_BASE_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
const googleConfigured = () => !!(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
const googleRedirectUri = (req) => process.env.GOOGLE_REDIRECT_URI || `${appBaseUrl(req)}/auth/google/callback`;
const emailConfigured = () => !!(process.env.EMAIL_API_KEY && process.env.EMAIL_FROM);
// Pix automático via Mercado Pago: só ativa com o token da conta da Pancho
// colado nas variáveis do Render. Sem token, segue o fallback manual honesto.
const mercadoPagoConfigured = () => !!process.env.MERCADO_PAGO_ACCESS_TOKEN;
const mercadoPagoApiBase = () => String(process.env.MERCADO_PAGO_API_BASE_URL || 'https://api.mercadopago.com').replace(/\/$/, '');
// A API do Mercado Pago aceita validade do Pix entre 30 minutos e 30 dias.
const pixExpirationMinutes = () => Math.min(30 * 24 * 60, Math.max(30, Math.round(Number(process.env.PIX_EXPIRATION_MINUTES) || 30)));
const loginKey = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
async function loginLockState(req, identifier) {
  const rawId = String(identifier || '').trim().toLowerCase();
  const normalizedId = rawId.includes('@') ? rawId : canonicalPhone(rawId);
  const keys = [loginKey(`id:${req.ip}|${normalizedId}`), loginKey(`ip:${req.ip}`)];
  const { rows } = await pool.query('SELECT key, failures, locked_until FROM login_attempts WHERE key = ANY($1)', [keys]);
  const now = Date.now();
  let waitMinutes = 0;
  for (const r of rows) {
    if (r.locked_until && new Date(r.locked_until).getTime() > now) {
      waitMinutes = Math.max(waitMinutes, Math.ceil((new Date(r.locked_until).getTime() - now) / 60000));
    }
  }
  return { keys, waitMinutes };
}
async function recordLoginFailure(keys) {
  for (const [idx, key] of keys.entries()) {
    const { rows } = await pool.query(
      `INSERT INTO login_attempts(key, failures, updated_at) VALUES($1, 1, CURRENT_TIMESTAMP)
       ON CONFLICT(key) DO UPDATE SET failures = login_attempts.failures + 1, updated_at = CURRENT_TIMESTAMP
       RETURNING failures`, [key]);
    const failures = Number(rows[0].failures || 0);
    // A chave só do IP tem limiar maior, para não travar uma rede inteira.
    const effective = idx === 0 ? failures : Math.max(0, failures - 15);
    const minutes = loginLockMinutes(effective);
    if (minutes > 0) {
      await pool.query('UPDATE login_attempts SET locked_until = $2 WHERE key = $1',
        [key, new Date(Date.now() + minutes * 60000)]);
    }
  }
}
async function clearLoginFailures(keys) {
  await pool.query('DELETE FROM login_attempts WHERE key = ANY($1)', [keys]).catch(() => {});
}
const normEmail = (e) => String(e || '').trim().toLowerCase();
const validEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normEmail(e));
async function findCustomerByEmail(email) {
  if (!validEmail(email)) return null;
  const { rows } = await pool.query('SELECT * FROM customers WHERE LOWER(email) = $1 ORDER BY id LIMIT 1', [normEmail(email)]);
  return rows[0] || null;
}
function pointsConfig(settings) {
  const cfg = {
    enabled: String(settings.points_enabled) === 'true',
    per_real: Math.max(0, Number(settings.points_per_real) || 0),
    discount_cents_per_point: Math.max(0, Math.round(Number(settings.points_discount_cents_per_point) || 0)),
    min_redeem: Math.max(0, Math.round(Number(settings.points_min_redeem) || 0)),
    validity_days: Math.max(0, Math.round(Number(settings.points_validity_days) || 0)),
    max_discount_percent: Math.min(100, Math.max(0, Number(settings.points_max_discount_percent ?? 10) || 0)),
  };
  cfg.cashback_percent = pointsCashbackPercent(cfg);
  return cfg;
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
async function expireUnpaidPixOrders() {
  const { rows } = await pool.query(
    `UPDATE orders SET status = 'cancelled', pix_status = 'expired'
      WHERE payment_method = 'pix' AND pix_confirmed = FALSE AND status = 'new'
        AND pix_expires_at IS NOT NULL AND pix_expires_at <= NOW()
      RETURNING *`);
  for (const order of rows) {
    await pool.query('INSERT INTO order_events(order_id, status) VALUES($1, $2)', [order.id, 'cancelled']);
    await reversePointsForCancel(order);
    await restoreStockForOrder(order);
    await logException('pix_expired', { orderId: order.id, phone: order.customer_phone, details: 'Pix não pago expirou e o pedido foi cancelado automaticamente.' });
  }
  return rows.length;
}
async function mercadoPagoFetch(pathname, options = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    return await fetch(`${mercadoPagoApiBase()}${pathname}`, {
      ...options,
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.MERCADO_PAGO_ACCESS_TOKEN}`,
        ...(options.headers || {}),
      },
    });
  } finally { clearTimeout(timer); }
}
async function createMercadoPagoPix(order, payerEmail, req) {
  const expiresAt = new Date(Date.now() + pixExpirationMinutes() * 60000);
  const body = {
    transaction_amount: Number((order.total_cents / 100).toFixed(2)),
    description: `Pedido #${order.id} — Pancho Artesanal Burguer`,
    payment_method_id: 'pix',
    external_reference: `pancho-order-${order.id}`,
    date_of_expiration: expiresAt.toISOString(),
    notification_url: `${appBaseUrl(req)}/api/webhooks/mercadopago`,
    payer: { email: payerEmail, first_name: String(order.customer_name || '').split(' ')[0] || undefined },
    metadata: { order_id: String(order.id) },
  };
  const response = await mercadoPagoFetch('/v1/payments', {
    method: 'POST',
    headers: { 'X-Idempotency-Key': `pancho-order-${order.id}` },
    body: JSON.stringify(body),
  });
  const payment = await response.json().catch(() => ({}));
  if (!response.ok || !payment.id) {
    console.warn('[mercadopago] criação do Pix recusada, status', response.status);
    return null;
  }
  const tx = payment.point_of_interaction && payment.point_of_interaction.transaction_data || {};
  const { rows } = await pool.query(
    `UPDATE orders SET pix_provider = 'mercadopago', pix_payment_id = $2, pix_status = $3,
            pix_qr_code = $4, pix_qr_code_base64 = $5, pix_ticket_url = $6, pix_expires_at = $7
      WHERE id = $1 RETURNING *`,
    [order.id, String(payment.id), String(payment.status || 'pending'), tx.qr_code || null,
     tx.qr_code_base64 || null, tx.ticket_url || null, expiresAt]);
  return rows[0] || order;
}
async function applyMercadoPagoPayment(payment) {
  if (!payment || !payment.id) return { applied: false };
  const { rows } = await pool.query('SELECT * FROM orders WHERE pix_payment_id = $1 ORDER BY id LIMIT 1', [String(payment.id)]);
  let order = rows[0];
  if (!order && payment.external_reference) {
    const m = String(payment.external_reference).match(/^pancho-order-(\d+)$/);
    if (m) {
      const found = await pool.query('SELECT * FROM orders WHERE id = $1', [Number(m[1])]);
      order = found.rows[0];
    }
  }
  if (!order || !pixPaymentMatchesOrder(order, payment)) return { applied: false };
  const status = String(payment.status || '');
  if (status === 'approved') {
    if (order.pix_confirmed) return { applied: false, duplicate: true, order };
    const nextStatus = order.status === 'cancelled' ? 'approved_after_cancel' : 'approved';
    const updated = await pool.query(
      `UPDATE orders SET pix_confirmed = TRUE, pix_status = $2, pix_provider = 'mercadopago', pix_payment_id = $3
        WHERE id = $1 AND pix_confirmed = FALSE RETURNING *`,
      [order.id, nextStatus, String(payment.id)]);
    return { applied: updated.rowCount > 0, duplicate: updated.rowCount === 0, order: updated.rows[0] || order };
  }
  if (['cancelled', 'rejected', 'refunded', 'charged_back'].includes(status) && !order.pix_confirmed) {
    await pool.query('UPDATE orders SET pix_status = $2 WHERE id = $1', [order.id, status]);
  } else if (status && !order.pix_confirmed) {
    await pool.query('UPDATE orders SET pix_status = $2 WHERE id = $1', [order.id, status]);
  }
  return { applied: false, order };
}
async function refreshMercadoPagoOrder(order) {
  if (!order || order.payment_method !== 'pix' || order.pix_confirmed || !mercadoPagoConfigured() || !order.pix_payment_id) return order;
  try {
    const response = await mercadoPagoFetch(`/v1/payments/${encodeURIComponent(order.pix_payment_id)}`);
    if (!response.ok) return order;
    const payment = await response.json().catch(() => null);
    const result = await applyMercadoPagoPayment(payment);
    if (result.order) return result.order;
    const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [order.id]);
    return rows[0] || order;
  } catch (e) {
    console.warn('[mercadopago] falha ao consultar pagamento');
    return order;
  }
}
function publicPix(order, settings) {
  if (!order || order.payment_method !== 'pix') return null;
  return {
    provider: order.pix_provider || (mercadoPagoConfigured() ? 'mercadopago' : 'manual'),
    status: order.pix_confirmed ? 'approved' : (order.pix_status || 'pending'),
    confirmed: !!order.pix_confirmed,
    qr_code: order.pix_qr_code || null,
    qr_code_base64: order.pix_qr_code_base64 || null,
    ticket_url: order.pix_ticket_url || null,
    expires_at: order.pix_expires_at || null,
    expires_minutes: pixExpirationMinutes(),
    manual_key: order.pix_provider === 'mercadopago' ? null : (settings ? settings.pix_key : null),
    manual_name: order.pix_provider === 'mercadopago' ? null : (settings ? settings.pix_name : null),
  };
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

// Taxa pela distância de ROTA de rua (Google Maps se houver chave no
// Render, senão OSRM/OpenStreetMap), nunca pela linha reta. Quem decide
// faixas, valores e até onde entrega é o dono, nas faixas salvas no
// painel — sem teto fixo no código. Fora da última faixa configurada,
// a entrega é recusada e oferece-se retirada. O cliente vê só o valor
// da taxa — faixa e distância ficam no painel.
const OUT_OF_AREA_MESSAGE = 'Não entregamos nesse endereço. Você pode retirar o pedido no balcão da Pancho.';
async function deliveryQuote(settings, zones, lat, lng) {
  const route = await routeDistanceKm(
    { lat: Number(settings.shop_lat), lng: Number(settings.shop_lng) },
    { lat: Number(lat), lng: Number(lng) }
  );
  if (!route) return { fee_cents: null, route_km: null, route_provider: null, route_minutes: null, out_of_area: false, route_failed: true };
  const zone = matchDeliveryZone(zones, route.km);
  if (!zone) return { fee_cents: null, route_km: route.km, route_provider: route.provider, route_minutes: route.duration_minutes ?? null, out_of_area: true, route_failed: false };
  return { fee_cents: zone.fee_cents, route_km: route.km, route_provider: route.provider, route_minutes: route.duration_minutes ?? null, out_of_area: false, route_failed: false };
}

function validateZones(zones) {
  if (!Array.isArray(zones) || zones.length === 0) return 'Informe ao menos uma faixa.';
  const sorted = [...zones].sort((a, b) => Number(a.min_km) - Number(b.min_km));
  if (Number(sorted[0].min_km) !== 0) return 'A primeira faixa deve começar em 0 km.';
  for (let i = 0; i < sorted.length; i++) {
    const z = sorted[i];
    const min = Number(z.min_km);
    const max = z.max_km === null || z.max_km === undefined || z.max_km === '' ? null : Number(z.max_km);
    const fee = Number(z.fee_cents);
    if (!Number.isFinite(min) || min < 0) return 'Confira o km inicial de todas as faixas — só números a partir de 0.';
    if (max !== null && (!Number.isFinite(max) || max <= min)) return 'O km final de cada faixa deve ser maior que o km inicial.';
    if (!Number.isFinite(fee) || fee < 0) return 'A taxa não pode ser negativa.';
    if (i > 0) {
      const prev = sorted[i - 1];
      const prevMax = prev.max_km === null || prev.max_km === undefined || prev.max_km === '' ? null : Number(prev.max_km);
      if (prevMax === null) return 'Só a última faixa pode ser aberta (sem limite).';
      if (min !== prevMax) return 'As faixas devem ser contínuas, sem buraco nem sobreposição: cada faixa começa onde a anterior termina.';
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
    pool.query('SELECT id, name, description, price_cents, category, price_from, active, image_key, turbine, stock_quantity, sold_out_date FROM products WHERE active = TRUE ORDER BY category, name'),
    getSettings(),
  ]);
  const today = todaySaoPaulo();
  res.json({
    products: products.rows.map((prod) => ({ ...prod, available: productAvailable(prod, today), sold_out_today: !productAvailable(prod, today) })),
    operation: operationConfig(settings),
    estimated_pickup: estimatedMinutes({ prepMinutes: operationConfig(settings).prep_minutes, pickup: true }),
    whatsapp: settings.whatsapp,
    pix_key: settings.pix_key,
    pix_name: settings.pix_name,
    shop_lat: Number(settings.shop_lat),
    shop_lng: Number(settings.shop_lng),
    address: settings.address,
    hours: settings.hours,
    google_enabled: googleConfigured(),
    email_recovery_enabled: emailConfigured(),
    pix_mp_enabled: mercadoPagoConfigured(),
    pix_expires_minutes: pixExpirationMinutes(),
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
    if (geocodeFailed) await logException('address_problem', { details: 'Endereço não encontrado no mapa ao estimar entrega.' });
    return res.json({ fee_cents: null, geocode_failed: geocodeFailed, estimated: estimatedMinutes({ prepMinutes: operationConfig(settings).prep_minutes }),
      message: geocodeFailed
        ? 'Não encontrei esse endereço no mapa — confira rua, número e cidade e tente de novo.'
        : 'Taxa de entrega a combinar no WhatsApp.' });
  }
  const quote = await deliveryQuote(settings, zones, la, lo);
  if (quote.out_of_area || quote.route_failed) {
    await logException('address_problem', { details: quote.out_of_area ? 'Endereço fora da área configurada ao estimar entrega.' : 'Rota não calculada ao estimar entrega.' });
  }
  // Cliente vê só o valor da taxa: sem faixa, sem distância, sem provedor.
  res.json({
    fee_cents: quote.fee_cents,
    estimated: estimatedMinutes({ prepMinutes: operationConfig(settings).prep_minutes, routeMinutes: quote.route_minutes }),
    min_order_far_applies: quote.route_km !== null && quote.route_km >= operationConfig(settings).min_order_far_km && operationConfig(settings).min_order_far_cents > 0,
    lat: la, lng: lo,
    out_of_area: quote.out_of_area,
    route_failed: quote.route_failed,
    message: quote.out_of_area ? OUT_OF_AREA_MESSAGE
      : quote.route_failed ? 'Não consegui calcular a rota até esse endereço agora — confira o endereço ou use sua localização.'
      : undefined,
  });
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
  if (!name || !phone || !password || !validNewPassword(password)) {
    return res.status(400).json({ error: 'Informe nome, celular e uma senha de ao menos 8 caracteres.' });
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
  const lock = await loginLockState(req, idf);
  if (lock.waitMinutes > 0) {
    return res.status(429).json({ error: `Muitas tentativas de login. Aguarde ${lock.waitMinutes} minuto(s) e tente de novo, ou use "Esqueci minha senha".` });
  }
  const customer = idf.includes('@') ? await findCustomerByEmail(idf) : await findCustomerByPhone(idf);
  if (!customer) {
    await recordLoginFailure(lock.keys);
    return res.status(401).json({ error: 'E-mail/celular ou senha inválidos.' });
  }
  if (!customer.password_hash && !customer.temp_password_hash) {
    await recordLoginFailure(lock.keys);
    return res.status(401).json({ error: 'E-mail/celular ou senha inválidos. Se sua conta é do Google, use o botão "Entrar com Google".' });
  }
  const given = String(password || '');

  // Primeiro a temporária: se ela conferir, precisa estar válida e sem uso.
  if (customer.temp_password_hash && await bcrypt.compare(given, customer.temp_password_hash)) {
    const expired = !customer.temp_password_expires_at || new Date(customer.temp_password_expires_at) <= new Date();
    if (expired || customer.temp_password_used_at) {
      await recordLoginFailure(lock.keys);
      return res.status(401).json({ error: 'Essa senha temporária expirou ou já foi usada. Solicite uma nova em "Esqueci minha senha".' });
    }
    await clearLoginFailures(lock.keys);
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

  const ok = customer.password_hash ? await bcrypt.compare(given, customer.password_hash) : false;
  if (!ok) {
    await recordLoginFailure(lock.keys);
    return res.status(401).json({ error: 'E-mail/celular ou senha inválidos.' });
  }
  await clearLoginFailures(lock.keys);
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
  if (!new_password || !validNewPassword(new_password)) return res.status(400).json({ error: 'Crie uma senha de ao menos 8 caracteres.' });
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
  if (!new_password || !validNewPassword(new_password)) {
    return res.status(400).json({ error: 'Crie uma senha de ao menos 8 caracteres.' });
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
  await expireUnpaidPixOrders().catch(() => {});
  const { rows } = await pool.query('SELECT * FROM orders WHERE customer_id = $1 ORDER BY id DESC', [req.session.customerId]);
  res.json({ orders: rows.map((o) => ({ ...o, items: JSON.parse(o.items_json) })) });
});

// ---------- orders ----------
async function buildOrder(reqBody, customer, options = {}) {
  const { items, payment_method, cash_amount_cents, notes, address_text, lat, lng, delivery_type, use_points } = reqBody;
  if (!Array.isArray(items) || items.length === 0) throw Object.assign(new Error('Sacola vazia.'), { status: 400 });
  if (!['pix', 'cash', 'card'].includes(payment_method)) throw Object.assign(new Error('Forma de pagamento inválida.'), { status: 400 });

  const merged = new Map();
  for (const it of items) {
    const id = Number(it.id);
    const qty = Math.max(1, Math.min(99, Math.round(Number(it.qty) || 1)));
    merged.set(id, Math.min(99, (merged.get(id) || 0) + qty));
  }
  const ids = [...merged.keys()];
  const { rows } = await pool.query(`SELECT id, name, price_cents, active, stock_quantity, sold_out_date FROM products WHERE id = ANY($1)`, [ids]);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const today = todaySaoPaulo();
  let subtotal = 0;
  const lineItems = [];
  for (const [id, qty] of merged.entries()) {
    const p = byId.get(id);
    if (!p || !productAvailable(p, today) || (p.stock_quantity !== null && p.stock_quantity !== undefined && qty > Number(p.stock_quantity))) {
      const name = p ? p.name : 'Um item da sacola';
      throw Object.assign(new Error(`“${name}” está esgotado/indisponível agora. Tire esse item da sacola e tente de novo.`),
        { status: 400, code: 'unavailable', product_name: name });
    }
    subtotal += p.price_cents * qty;
    lineItems.push({ id: p.id, name: p.name, price_cents: p.price_cents, qty });
  }

  const settings = await getSettings();
  const zones = await getZones();
  let fee = null, la = lat ?? null, lo = lng ?? null;
  let routeKm = null, routeProvider = null, routeMinutes = null;
  if (delivery_type === 'pickup') {
    fee = 0;
  } else {
    if ((la === null || lo === null) && address_text) {
      const g = await geocodeAddress(address_text);
      if (g) { la = g.lat; lo = g.lng; }
    }
    if (la !== null && lo !== null && Number.isFinite(Number(la)) && Number.isFinite(Number(lo))) {
      const quote = await deliveryQuote(settings, zones, la, lo);
      routeKm = quote.route_km; routeProvider = quote.route_provider; routeMinutes = quote.route_minutes;
      if (quote.out_of_area && !options.allowOutOfArea) {
        throw Object.assign(new Error(OUT_OF_AREA_MESSAGE), { status: 400, code: 'out_of_area' });
      }
      fee = quote.fee_cents;
      // Rota falhou -> fee null ("a combinar"), nunca taxa inventada pela reta.
      // Pedido manual do dono pode informar taxa manual depois (allowOutOfArea
      // só é usado ali, com taxa manual explícita do dono).
      if (quote.out_of_area && options.allowOutOfArea) fee = null;
    }
    // no location at all -> fee stays null: "a combinar no WhatsApp", never invented
  }
  // Pontos: desconto só sobre o subtotal (sem taxa), nunca total negativo.
  let pointsDiscount = 0, pointsRedeemed = 0;
  const cfg = pointsConfig(settings);
  if (use_points && customer && cfg.enabled && cfg.discount_cents_per_point > 0) {
    const balance = await pointsBalance(customer.id);
    const wanted = use_points === true ? balance : Math.max(0, Math.round(Number(use_points) || 0));
    const redemption = pointsRedemption({ subtotalCents: subtotal, balance, wanted, cfg });
    pointsDiscount = redemption.discountCents;
    pointsRedeemed = redemption.pointsRedeemed;
  }
  const operation = operationConfig(settings);
  if (!options.manual) {
    const requiredMin = requiredMinOrderCents({
      deliveryType: delivery_type, routeKm,
      minOrderCents: operation.min_order_cents,
      minOrderFarCents: operation.min_order_far_cents,
      minOrderFarKm: operation.min_order_far_km,
    });
    if (requiredMin > 0 && subtotal < requiredMin) {
      throw Object.assign(new Error(`Pedido mínimo de ${BRL(requiredMin)} para esse endereço. Faltam ${BRL(requiredMin - subtotal)} em itens.`),
        { status: 400, code: 'min_order' });
    }
  }
  const estimated = estimatedMinutes({ prepMinutes: operation.prep_minutes, routeMinutes, pickup: delivery_type === 'pickup' });
  const total = subtotal - pointsDiscount + (fee || 0);

  let change = null, cashAmount = null;
  if (payment_method === 'cash') {
    cashAmount = Number(cash_amount_cents);
    if (!cashAmount || cashAmount < total) throw Object.assign(new Error(`O valor em dinheiro (${BRL(cashAmount || 0)}) é menor que o total (${BRL(total)}).`), { status: 400 });
    change = cashAmount - total;
  }
  return { lineItems, subtotal, fee, total, change, cashAmount, la, lo, customer, settings, pointsDiscount, pointsRedeemed, routeKm, routeProvider, routeMinutes, estimated };
}

app.post('/api/orders', async (req, res) => {
  try {
    await expireUnpaidPixOrders().catch(() => {});
    let customer = null;
    if (req.session.customerId) {
      const { rows } = await pool.query('SELECT * FROM customers WHERE id = $1', [req.session.customerId]);
      customer = rows[0] || null;
    }
    if (customer && (customer.must_change_password || req.session.mustChangePassword)) {
      return res.status(403).json({ error: 'Você entrou com a senha temporária. Crie uma nova senha em Minha conta para continuar e fazer o pedido.' });
    }
    const b = req.body || {};
    const clientRequestId = String(b.client_request_id || '').trim().slice(0, 80) || null;
    if (clientRequestId) {
      const existing = await pool.query('SELECT * FROM orders WHERE client_request_id = $1 ORDER BY id LIMIT 1', [clientRequestId]);
      if (existing.rows.length) {
        await logException('duplicate_blocked', { orderId: existing.rows[0].id, phone: existing.rows[0].customer_phone, details: 'Reenvio duplicado bloqueado; retornou o pedido já criado.' });
        const order = await refreshMercadoPagoOrder(existing.rows[0]);
        const settings = await getSettings();
        return res.json({
          duplicate: true,
          order_id: order.id, total_cents: order.total_cents, delivery_fee_cents: order.delivery_fee_cents,
          points_discount_cents: order.points_discount_cents, points_redeemed: order.points_redeemed,
          change_cents: order.change_cents, pix_key: settings.pix_key, pix_name: settings.pix_name,
          estimated: order.estimated_minutes_min ? { min: order.estimated_minutes_min, max: order.estimated_minutes_max, label: `${order.estimated_minutes_min}–${order.estimated_minutes_max} min` } : null,
          pix: publicPix(order, settings),
          whatsapp_link: waLink(settings.whatsapp, `Olá! Fiz o pedido #${order.id} na Pancho Artesanal Burguer.\nTotal: ${BRL(order.total_cents)}`),
        });
      }
    }
    const name = (customer && customer.name) || b.customer_name;
    const phone = (customer && customer.phone) || digits(b.customer_phone || '');
    if (!name || !phone) return res.status(400).json({ error: 'Informe nome e celular.' });
    const payerEmail = normEmail(b.customer_email || b.email || (customer && customer.email) || '');
    if (b.payment_method === 'pix' && mercadoPagoConfigured() && !validEmail(payerEmail)) {
      return res.status(400).json({ error: 'Para pagar no Pix pelo site, informe um e-mail válido. É nele que o Mercado Pago identifica a cobrança.' });
    }
    const address = b.address_text || (customer ? [customer.street, customer.number, customer.neighbourhood, customer.city].filter(Boolean).join(', ') : '');
    const built = await buildOrder({ ...b, address_text: address, lat: b.lat ?? (customer && customer.lat), lng: b.lng ?? (customer && customer.lng) }, customer);
    if (b.payment_method === 'pix' && mercadoPagoConfigured() && built.fee === null) {
      return res.status(400).json({ error: 'Não consegui calcular a taxa de entrega desse endereço, então não dá para gerar o Pix com o valor exato. Confira o endereço ou use a localização.' });
    }
    const pixExpiresAt = b.payment_method === 'pix' ? new Date(Date.now() + pixExpirationMinutes() * 60000) : null;
    await reserveStock(built.lineItems);
    let rows;
    try {
      ({ rows } = await pool.query(
        `INSERT INTO orders(customer_id, customer_name, customer_phone, address_text, lat, lng, items_json, subtotal_cents, delivery_fee_cents, total_cents, payment_method, cash_amount_cents, change_cents, notes, points_discount_cents, points_redeemed, client_request_id, pix_provider, pix_status, pix_expires_at, delivery_route_km, delivery_route_provider, estimated_minutes_min, estimated_minutes_max)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24) RETURNING *`,
        [customer ? customer.id : null, name, phone, address, built.la, built.lo, JSON.stringify(built.lineItems), built.subtotal, built.fee, built.total, b.payment_method, built.cashAmount, built.change, b.notes || '', built.pointsDiscount, built.pointsRedeemed, clientRequestId,
         b.payment_method === 'pix' ? (mercadoPagoConfigured() ? 'mercadopago' : 'manual') : null,
         b.payment_method === 'pix' ? 'pending' : null, pixExpiresAt, built.routeKm, built.routeProvider, built.estimated.min, built.estimated.max]
      ));
    } catch (e) {
      await releaseReservedStock(built.lineItems);
      if (e.code === '23505' && clientRequestId) {
        await logException('duplicate_blocked', { phone, details: 'Duplicado bloqueado pelo identificador do checkout.' });
        const existing = await pool.query('SELECT * FROM orders WHERE client_request_id = $1 ORDER BY id LIMIT 1', [clientRequestId]);
        if (existing.rows.length) {
          const order = existing.rows[0];
          const settings = built.settings;
          return res.json({ duplicate: true, order_id: order.id, total_cents: order.total_cents,
            delivery_fee_cents: order.delivery_fee_cents, points_discount_cents: order.points_discount_cents,
            points_redeemed: order.points_redeemed, change_cents: order.change_cents,
            pix_key: settings.pix_key, pix_name: settings.pix_name, pix: publicPix(order, settings),
            whatsapp_link: waLink(settings.whatsapp, `Olá! Fiz o pedido #${order.id} na Pancho Artesanal Burguer.\nTotal: ${BRL(order.total_cents)}`) });
        }
      }
      throw e;
    }
    let order = rows[0];
    const orderId = order.id;
    if (customer && built.pointsRedeemed > 0) {
      await pool.query(`INSERT INTO points_ledger(customer_id, order_id, points, type, note)
        VALUES($1,$2,$3,'redeem',$4) ON CONFLICT DO NOTHING`,
        [customer.id, orderId, -built.pointsRedeemed, `Pontos usados no pedido #${orderId}`]);
    }
    await pool.query('INSERT INTO order_events(order_id, status) VALUES($1, $2)', [orderId, 'new']);
    let pixWarning = null;
    if (b.payment_method === 'pix' && mercadoPagoConfigured()) {
      try {
        const created = await createMercadoPagoPix(order, payerEmail, req);
        if (created) order = created;
        else {
          pixWarning = 'Não consegui gerar o QR Code automático agora. Use a chave Pix da loja e confirme no WhatsApp.';
          const upd = await pool.query("UPDATE orders SET pix_provider = 'manual', pix_status = 'manual_fallback' WHERE id = $1 RETURNING *", [orderId]);
          order = upd.rows[0] || order;
        }
      } catch (e) {
        console.warn('[mercadopago] falha ao criar Pix');
        pixWarning = 'Não consegui gerar o QR Code automático agora. Use a chave Pix da loja e confirme no WhatsApp.';
        const upd = await pool.query("UPDATE orders SET pix_provider = 'manual', pix_status = 'manual_fallback' WHERE id = $1 RETURNING *", [orderId]);
        order = upd.rows[0] || order;
      }
    }
    const settings = built.settings;
    res.json({
      order_id: orderId, total_cents: built.total, delivery_fee_cents: built.fee, points_discount_cents: built.pointsDiscount, points_redeemed: built.pointsRedeemed,
      change_cents: built.change, pix_key: settings.pix_key, pix_name: settings.pix_name,
      pix: publicPix(order, settings), pix_warning: pixWarning, estimated: built.estimated,
      whatsapp_link: waLink(settings.whatsapp, `Olá! Fiz o pedido #${orderId} na Pancho Artesanal Burguer.\nTotal: ${BRL(built.total)}${built.fee === null ? ' + taxa de entrega a combinar' : ''}\nPagamento: ${b.payment_method === 'pix' ? 'Pix' : b.payment_method === 'cash' ? `Dinheiro — vou pagar com ${BRL(built.cashAmount)} (troco de ${BRL(built.change)})` : 'Cartão na maquininha'}`),
    });
  } catch (e) {
    if (e.code === 'unavailable') await logException('item_unavailable', { phone: digits((req.body || {}).customer_phone || ''), details: e.message });
    if (e.code === 'out_of_area') await logException('address_problem', { phone: digits((req.body || {}).customer_phone || ''), details: 'Pedido recusado por endereço fora da área configurada.' });
    res.status(e.status || 500).json({ error: e.message || 'Não foi possível registrar o pedido.' });
  }
});

// Status do Pix para a tela do cliente: consulta o Mercado Pago no servidor,
// nunca confia só no navegador.
app.get('/api/orders/:id/pix-status', async (req, res) => {
  await expireUnpaidPixOrders().catch(() => {});
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const order = await refreshMercadoPagoOrder(rows[0]);
  res.json({
    order_id: order.id,
    status: order.status,
    pix_confirmed: !!order.pix_confirmed,
    pix_status: order.pix_confirmed ? 'approved' : (order.pix_status || null),
    pix_expires_at: order.pix_expires_at || null,
  });
});

async function mercadoPagoWebhook(req, res) {
  try {
    const dataId = (req.query && (req.query['data.id'] || req.query.data_id)) || (req.body && req.body.data && req.body.data.id) || null;
    const secret = process.env.MERCADO_PAGO_WEBHOOK_SECRET || '';
    if (secret && !verifyMercadoPagoSignature({
      signatureHeader: req.get('x-signature'),
      requestId: req.get('x-request-id'),
      dataId,
      secret,
    })) {
      return res.status(401).json({ error: 'Assinatura inválida.' });
    }
    if (!mercadoPagoConfigured() || !dataId) return res.json({ ok: true, ignored: true });
    const response = await mercadoPagoFetch(`/v1/payments/${encodeURIComponent(String(dataId))}`);
    if (!response.ok) return res.json({ ok: true, ignored: true });
    const payment = await response.json().catch(() => null);
    await applyMercadoPagoPayment(payment);
    return res.json({ ok: true });
  } catch (e) {
    console.warn('[mercadopago] falha no webhook');
    return res.json({ ok: true });
  }
}
app.post('/api/webhooks/mercadopago', mercadoPagoWebhook);
app.post('/webhooks/mercadopago', mercadoPagoWebhook);

// ---------- thermal receipt (58mm / 80mm) ----------
function receiptHtml(o, settings, widthMm, isTest = false) {
  const width = receiptWidthMm(widthMm);
  const items = JSON.parse(o.items_json);
  const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const lines = items.map((i) => `<tr><td>${i.qty}x ${esc(i.name)}</td><td class="r">${BRL(i.price_cents * i.qty)}</td></tr>`).join('');
  const payLine = o.payment_method === 'pix'
    ? (o.pix_confirmed ? 'Pix — PAGO COM PIX ✓' : 'Pix — aguardando confirmação')
    : o.payment_method === 'cash'
      ? `Dinheiro — pago com ${BRL(o.cash_amount_cents || 0)} — TROCO: ${BRL(o.change_cents || 0)}`
      : 'Cartão na maquininha';
  const font = width === 58 ? 11 : 12;
  const big = width === 58 ? 13 : 15;
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Comanda #${o.id}</title><style>
    @page{size:${width}mm auto;margin:0}
    *{box-sizing:border-box}
    body{font-family:monospace;width:${width}mm;max-width:${width}mm;margin:0 auto;padding:2mm;color:#000;overflow-wrap:anywhere;word-break:break-word}
    h1{font-size:${big}px;text-align:center;margin:4px 0} p,td{font-size:${font}px;line-height:1.35}
    table{width:100%;border-collapse:collapse} td{padding:2px 0;vertical-align:top} .r{text-align:right;white-space:nowrap;padding-left:6px}
    .big{font-size:${big}px;font-weight:bold} .center{text-align:center}
    hr{border:none;border-top:1px dashed #000}
    @media print{html,body{width:${width}mm} body{margin:0}}
  </style></head><body>
  <h1>PANCHO ARTESANAL BURGUER</h1>
  ${isTest ? '<p class="center big">COMANDA DE TESTE</p>' : ''}
  <p class="center">${esc(settings.address)}<br>${esc(settings.hours)} — ${esc(settings.whatsapp)}</p><hr>
  <p class="big">PEDIDO #${o.id} — ${STATUS_LABEL[o.status] || o.status}</p>
  <p>Cliente: ${esc(o.customer_name)} — ${esc(o.customer_phone)}<br>Endereço: ${esc(o.address_text)}${o.notes ? `<br>Obs: ${esc(o.notes)}` : ''}</p><hr>
  <table>${lines}</table><hr>
  <p>Subtotal: ${BRL(o.subtotal_cents)}<br>${o.points_discount_cents ? `Desconto de pontos (${o.points_redeemed} pontos): -${BRL(o.points_discount_cents)}<br>` : ''}Taxa de entrega: ${o.delivery_fee_cents === null ? 'a combinar no WhatsApp' : BRL(o.delivery_fee_cents)}<br><span class="big">TOTAL: ${BRL(o.total_cents)}</span></p>
  <p class="big">${payLine}</p>
  <p class="center">${new Date(o.created_at).toLocaleString('pt-BR')}</p>
  <script>window.print();</script>
  </body></html>`;
}
app.get('/receipt/test', requireAdmin, async (req, res) => {
  const settings = await getSettings();
  const width = receiptWidthMm(req.query.width || settings.receipt_width_mm);
  const sample = {
    id: 'TESTE', status: 'preparing', customer_name: 'Cliente de teste com nome bem comprido',
    customer_phone: '5547988493651',
    address_text: 'Rua de Teste Bem Comprida, 1234, Bairro Bananal do Sul, Guaramirim/SC',
    notes: 'Sem cebola, ponto da carne ao ponto, maionese à parte e observação comprida para conferir se não corta.',
    items_json: JSON.stringify([
      { qty: 2, name: 'Hambúrguer artesanal de teste com nome comprido', price_cents: 3500 },
      { qty: 1, name: 'Refrigerante lata', price_cents: 700 },
    ]),
    subtotal_cents: 7700, points_discount_cents: 200, points_redeemed: 100,
    delivery_fee_cents: 500, total_cents: 8000, payment_method: 'cash',
    cash_amount_cents: 10000, change_cents: 2000, pix_confirmed: false,
    created_at: new Date(),
  };
  res.send(receiptHtml(sample, settings, width, true));
});
app.get('/receipt/:id', requireAdmin, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).send('Pedido não encontrado.');
  const settings = await getSettings();
  const width = receiptWidthMm(req.query.width || settings.receipt_width_mm);
  res.send(receiptHtml(rows[0], settings, width));
});

// ---------- admin ----------
app.post('/api/admin/login', async (req, res) => {
  const { password } = req.body || {};
  const lock = await loginLockState(req, 'admin');
  if (lock.waitMinutes > 0) return res.status(429).json({ error: `Muitas tentativas. Aguarde ${lock.waitMinutes} minuto(s).` });
  let ok = false;
  if (ADMIN_PASSWORD.startsWith('$2')) ok = bcrypt.compareSync(String(password || ''), ADMIN_PASSWORD);
  else ok = String(password || '') === ADMIN_PASSWORD;
  if (!ok) { await recordLoginFailure(lock.keys); return res.status(401).json({ error: 'Senha incorreta.' }); }
  await clearLoginFailures(lock.keys);
  req.session.admin = true;
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => { req.session.admin = null; res.json({ ok: true }); });

app.get('/api/admin/data', requireAdmin, async (req, res) => {
  await expireUnpaidPixOrders().catch(() => {});
  const monthParam = String(req.query.month || '');
  const [orders, products, customers, settings, zones, exceptions] = await Promise.all([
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
    pool.query('SELECT * FROM exception_events ORDER BY id DESC LIMIT 200').catch(() => ({ rows: [] })),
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
    exceptions: (() => {
      const labels = { pix_expired: 'Pix expirado/não pago', cancelled_after_ready: 'Cancelado depois de pronto', address_problem: 'Endereço problemático', duplicate_blocked: 'Duplicado bloqueado', item_unavailable: 'Item indisponível tentado', ingredient_shortage: 'Insumo no mínimo/faltando' };
      const counts = {};
      for (const e of exceptions.rows) counts[e.type] = (counts[e.type] || 0) + 1;
      const byPhone = {};
      for (const e of exceptions.rows) if (e.customer_phone) byPhone[e.customer_phone] = (byPhone[e.customer_phone] || 0) + 1;
      const repeat = Object.entries(byPhone).filter(([, n]) => n >= 3).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([phone, n]) => ({ phone, count: n }));
      return {
        counts: Object.entries(counts).map(([type, count]) => ({ type, label: labels[type] || type, count })),
        recent: exceptions.rows.slice(0, 50).map((e) => ({ ...e, label: labels[e.type] || e.type })),
        repeat_customers: repeat,
      };
    })(),
    readiness: [
      { key: 'google', label: 'Login com Google', done: googleConfigured(), hint: googleConfigured() ? 'Configurado' : 'Criar projeto/credencial no Google Cloud e colar variáveis no Render' },
      { key: 'email', label: 'Recuperação de senha por e-mail', done: emailConfigured(), hint: emailConfigured() ? 'Configurado' : 'Criar Resend/Brevo, verificar domínio e colar variáveis no Render' },
      { key: 'mercado_pago', label: 'Pix automático Mercado Pago', done: mercadoPagoConfigured(), hint: mercadoPagoConfigured() ? 'Configurado' : 'Conta/aplicação da Pancho + token e segredo do webhook só no Render' },
      { key: 'pix_manual', label: 'Chave Pix manual (fallback)', done: !!(settings.pix_key && settings.pix_name), hint: settings.pix_key ? 'Chave cadastrada' : 'Cadastrar chave e titular nos Ajustes' },
      { key: 'shop_point', label: 'Ponto exato da loja no mapa', done: String(settings.shop_point_confirmed) === 'true', hint: 'Confirmar latitude/longitude exatas com o dono e marcar nos Ajustes' },
      { key: 'photos', label: 'Fotos reais dos produtos', done: String(settings.photos_real_confirmed) === 'true' || (products.rows.length > 0 && products.rows.every((prod) => !!prod.image_key)), hint: `${products.rows.filter((prod) => !!prod.image_key).length}/${products.rows.length} produtos com foto própria; pedir fotos reais ao dono` },
      { key: 'domain', label: 'Domínio próprio', done: String(settings.domain_configured) === 'true', hint: 'Comprar panchoburguer.com.br no nome do dono após aprovação e apontar DNS' },
      { key: 'hosting', label: 'Hospedagem paga sempre ligada', done: String(settings.hosting_paid) === 'true', hint: 'Trocar Render Free pela instância paga mais barata no go-live' },
      { key: 'ingredient_stock', label: 'Estoque de insumos ativado', done: String(settings.ingredient_stock_enabled) === 'true', hint: 'Na aba Estoque & gestão: lançar saldo inicial dos insumos, conferir fichas técnicas e ativar o controle' },
      { key: 'admin_password', label: 'Senha definitiva do admin', done: !!process.env.ADMIN_PASSWORD, hint: process.env.ADMIN_PASSWORD ? 'Senha definida no ambiente' : 'Definir senha forte no Render; não usar demonstração' },
    ],
    integrations: {
      mercado_pago_configured: mercadoPagoConfigured(),
      mercado_pago_webhook_secret_configured: !!process.env.MERCADO_PAGO_WEBHOOK_SECRET,
      google_configured: googleConfigured(),
      email_configured: emailConfigured(),
      pix_expires_minutes: pixExpirationMinutes(),
      google_maps_configured: !!process.env.GOOGLE_MAPS_API_KEY,
    },
  });
});

app.post('/api/admin/orders/:id/status', requireAdmin, async (req, res) => {
  await expireUnpaidPixOrders().catch(() => {});
  const { status } = req.body || {};
  if (!['new', 'preparing', 'out', 'delivered', 'cancelled'].includes(status)) return res.status(400).json({ error: 'Status inválido.' });
  const { rows } = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const o = rows[0];
  if (status === 'preparing' && o.payment_method === 'pix' && !o.pix_confirmed) {
    return res.status(400).json({ error: 'Pedido no Pix só vai para preparo depois que o pagamento for confirmado no sistema.' });
  }
  await pool.query('UPDATE orders SET status = $1 WHERE id = $2', [status, o.id]);
  await pool.query('INSERT INTO order_events(order_id, status) VALUES($1, $2)', [o.id, status]);
  if (['preparing', 'out', 'delivered'].includes(status)) {
    await applyIngredientStockForOrder({ ...o, status }).catch((e) => console.warn('[estoque] falha na baixa de insumos do pedido', o.id, e.message));
  }
  if (status === 'delivered') await awardPointsForOrder({ ...o, status });
  if (status === 'cancelled' && o.status !== 'cancelled') {
    await reversePointsForCancel(o);
    await restoreStockForOrder(o);
    const fresh = await pool.query('SELECT * FROM orders WHERE id = $1', [o.id]);
    await reverseIngredientStockForOrder(fresh.rows[0] || o).catch((e) => console.warn('[estoque] falha na devolução de insumos do pedido', o.id, e.message));
    if (['preparing', 'out'].includes(o.status)) {
      await logException('cancelled_after_ready', { orderId: o.id, phone: o.customer_phone, details: `Cancelado depois de entrar em preparo/entrega (estava: ${o.status}).` });
    }
  }
  const settings = await getSettings();
  const updated = { ...o, status };
  res.json({ ok: true, whatsapp_link: waLink(o.customer_phone, orderWhatsAppText(updated, settings)) });
});

app.post('/api/admin/orders/:id/confirm-pix', requireAdmin, async (req, res) => {
  const found = await pool.query('SELECT * FROM orders WHERE id = $1', [req.params.id]);
  if (!found.rows.length) return res.status(404).json({ error: 'Pedido não encontrado.' });
  const order = found.rows[0];
  if (order.pix_provider === 'mercadopago' && order.pix_payment_id && !order.pix_confirmed) {
    const refreshed = await refreshMercadoPagoOrder(order);
    if (!refreshed.pix_confirmed) {
      return res.status(400).json({ error: 'Esse Pix é automático do Mercado Pago e ainda não consta como pago. Não precisa confirmar no WhatsApp; aguarde o pagamento ou a expiração.' });
    }
    return res.json({ ok: true, order: refreshed });
  }
  const { rows } = await pool.query("UPDATE orders SET pix_confirmed = TRUE, pix_status = 'approved' WHERE id = $1 RETURNING *", [req.params.id]);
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
    const clientRequestId = String(b.client_request_id || '').trim().slice(0, 80) || null;
    if (clientRequestId) {
      const existing = await pool.query('SELECT * FROM orders WHERE client_request_id = $1 ORDER BY id LIMIT 1', [clientRequestId]);
      if (existing.rows.length) { await logException('duplicate_blocked', { orderId: existing.rows[0].id, phone: existing.rows[0].customer_phone, details: 'Pedido manual duplicado bloqueado.' }); return res.json({ ok: true, duplicate: true, order_id: existing.rows[0].id, total_cents: existing.rows[0].total_cents }); }
    }
    const name = (customer && customer.name) || b.customer_name;
    const phone = (customer && customer.phone) || digits(b.customer_phone || '');
    if (!name || !phone) return res.status(400).json({ error: 'Informe o cliente.' });
    const address = b.address_text || (customer ? [customer.street, customer.number, customer.neighbourhood, customer.city].filter(Boolean).join(', ') : '');
    const hasManualFee = b.manual_fee_cents !== undefined && b.manual_fee_cents !== null && b.manual_fee_cents !== '';
    let built = await buildOrder({ ...b, address_text: address, lat: b.lat ?? (customer && customer.lat), lng: b.lng ?? (customer && customer.lng) }, customer, { allowOutOfArea: hasManualFee, manual: true });
    if (built.fee === null && hasManualFee) {
      built = { ...built, fee: Number(b.manual_fee_cents), total: built.subtotal - (built.pointsDiscount || 0) + Number(b.manual_fee_cents) };
      if (b.payment_method === 'cash' && built.cashAmount < built.total) return res.status(400).json({ error: 'O valor em dinheiro é menor que o total.' });
      if (b.payment_method === 'cash') built = { ...built, change: built.cashAmount - built.total };
    }
    await reserveStock(built.lineItems);
    let rows;
    try {
      ({ rows } = await pool.query(
        `INSERT INTO orders(customer_id, customer_name, customer_phone, address_text, lat, lng, items_json, subtotal_cents, delivery_fee_cents, total_cents, payment_method, cash_amount_cents, change_cents, notes, points_discount_cents, points_redeemed, client_request_id, pix_provider, pix_status, pix_expires_at, delivery_route_km, delivery_route_provider, estimated_minutes_min, estimated_minutes_max)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24) RETURNING id`,
        [customer ? customer.id : null, name, phone, address, built.la, built.lo, JSON.stringify(built.lineItems), built.subtotal, built.fee, built.total, b.payment_method, built.cashAmount, built.change, b.notes || '', built.pointsDiscount || 0, built.pointsRedeemed || 0, clientRequestId,
         b.payment_method === 'pix' ? 'manual' : null, b.payment_method === 'pix' ? 'pending' : null,
         null, built.routeKm, built.routeProvider, built.estimated.min, built.estimated.max]
      ));
    } catch (e) { await releaseReservedStock(built.lineItems); throw e; }
    if (customer && built.pointsRedeemed > 0) {
      await pool.query(`INSERT INTO points_ledger(customer_id, order_id, points, type, note)
        VALUES($1,$2,$3,'redeem',$4) ON CONFLICT DO NOTHING`,
        [customer.id, rows[0].id, -built.pointsRedeemed, `Pontos usados no pedido #${rows[0].id}`]);
    }
    await pool.query('INSERT INTO order_events(order_id, status) VALUES($1, $2)', [rows[0].id, 'new']);
    if (b.payment_method !== 'pix') {
      const created = await pool.query('SELECT * FROM orders WHERE id = $1', [rows[0].id]);
      await applyIngredientStockForOrder(created.rows[0]).catch((e) => console.warn('[estoque] falha na baixa do pedido manual', rows[0].id, e.message));
    }
    res.json({ ok: true, order_id: rows[0].id, total_cents: built.total, estimated: built.estimated });
  } catch (e) {
    if (e.code === 'unavailable') await logException('item_unavailable', { phone: digits((req.body || {}).customer_phone || ''), details: 'Pedido manual: ' + e.message });
    res.status(e.status || 500).json({ error: e.message || 'Não foi possível registrar o pedido.' });
  }
});

app.post('/api/admin/products', requireAdmin, async (req, res) => {
  const { id, name, description, price_cents, category, price_from, active, image_key, turbine, stock_quantity, sold_out_today } = req.body || {};
  const stockQty = stock_quantity === '' || stock_quantity === null || stock_quantity === undefined ? null : Math.max(0, Math.round(Number(stock_quantity) || 0));
  const soldOutDate = sold_out_today ? todaySaoPaulo() : null;
  if (!name || price_cents === undefined || !category) return res.status(400).json({ error: 'Informe nome, preço e categoria.' });
  const img = (image_key || '').trim() || null;
  // Foto pode ser URL (https://…) ou data URL (data:image/…) vinda do upload
  // do aparelho, reduzida no navegador e salva no banco. Qualquer outro
  // valor é ignorado para não quebrar o cardápio.
  if (img && !/^https?:\/\//i.test(img) && !/^data:image\/(jpeg|png|webp);base64,/i.test(img)) return res.status(400).json({ error: 'Foto inválida — use o upload do aparelho ou uma URL de imagem (https://…).' });
  if (img && img.length > 400000) return res.status(400).json({ error: 'Foto muito grande — escolha uma foto menor (o navegador reduz para até 800 px).' });
  if (id) {
    const { rows } = await pool.query('UPDATE products SET name=$2, description=$3, price_cents=$4, category=$5, price_from=$6, active=$7, image_key=$8, turbine=$9, stock_quantity=$10, sold_out_date=$11 WHERE id=$1 RETURNING *', [id, name, description || '', price_cents, category, !!price_from, active !== false, img, !!turbine, stockQty, soldOutDate]);
    if (!rows.length) return res.status(404).json({ error: 'Produto não encontrado.' });
    return res.json({ product: rows[0] });
  }
  const { rows } = await pool.query('INSERT INTO products(name, description, price_cents, category, price_from, active, image_key, turbine, stock_quantity, sold_out_date) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *', [name, description || '', price_cents, category, !!price_from, active !== false, img, !!turbine, stockQty, soldOutDate]);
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
  const allowed = ['whatsapp', 'pix_key', 'pix_name', 'shop_lat', 'shop_lng', 'address', 'hours', 'points_enabled', 'points_per_real', 'points_discount_cents_per_point', 'points_min_redeem', 'points_validity_days', 'points_max_discount_percent', 'receipt_width_mm', 'prep_minutes', 'min_order_cents', 'min_order_far_cents', 'min_order_far_km', 'shop_point_confirmed', 'domain_configured', 'hosting_paid', 'photos_real_confirmed', 'ingredient_stock_enabled'];
  if (req.body.prep_minutes !== undefined) req.body.prep_minutes = String(Math.min(180, Math.max(5, Math.round(Number(req.body.prep_minutes) || 25))));
  for (const k of ['min_order_cents', 'min_order_far_cents']) if (req.body[k] !== undefined) req.body[k] = String(Math.max(0, Math.round(Number(req.body[k]) || 0)));
  if (req.body.min_order_far_km !== undefined) req.body.min_order_far_km = String(Math.max(0, Number(req.body.min_order_far_km) || 0));
  if (req.body.receipt_width_mm !== undefined) req.body.receipt_width_mm = String(receiptWidthMm(req.body.receipt_width_mm));
  for (const k of allowed) {
    if (req.body[k] !== undefined) {
      await pool.query('INSERT INTO settings(key, value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value', [k, String(req.body[k])]);
    }
  }
  res.json({ ok: true, settings: await getSettings() });
});

// ---------- estoque de insumos / gestão (só admin) ----------
const numOrNull = (v) => (v === '' || v === null || v === undefined ? null : Number(v));

app.get('/api/admin/inventory', requireAdmin, async (req, res) => {
  try {
    const monthParam = String(req.query.month || '');
    const month = /^\d{4}-\d{2}$/.test(monthParam) ? monthParam : monthKeySaoPaulo();
    const [settings, ingredients, recipes, products, movements, purchases, consumption, monthRows] = await Promise.all([
      getSettings(),
      pool.query('SELECT * FROM ingredients ORDER BY active DESC, category, name'),
      pool.query(`SELECT pr.product_id, pr.ingredient_id, pr.quantity, i.name AS ingredient_name, i.unit, i.category AS ingredient_category, i.cost_cents_per_unit
                    FROM product_recipes pr JOIN ingredients i ON i.id = pr.ingredient_id
                   ORDER BY pr.product_id, i.name`),
      pool.query('SELECT id, name, category, price_cents, active FROM products ORDER BY category, name'),
      pool.query(`SELECT m.*, i.name AS ingredient_name, i.unit
                    FROM stock_movements m JOIN ingredients i ON i.id = m.ingredient_id
                   WHERE m.month_key = $1 ORDER BY m.id DESC LIMIT 300`, [month]),
      pool.query('SELECT * FROM stock_purchases ORDER BY id DESC LIMIT 50'),
      pool.query(`SELECT ingredient_id, COALESCE(SUM(-quantity_delta),0) AS consumed
                    FROM stock_movements
                   WHERE type = 'sale' AND created_at >= NOW() - INTERVAL '30 days'
                   GROUP BY ingredient_id`),
      pool.query(`SELECT DISTINCT month_key FROM stock_movements
                   UNION SELECT DISTINCT month_key FROM stock_purchases ORDER BY 1 DESC`),
    ]);
    const consumedById = new Map(consumption.rows.map((r) => [r.ingredient_id, Number(r.consumed) || 0]));
    const ingredientRows = ingredients.rows.map((i) => {
      const consumed30 = consumedById.get(i.id) || 0;
      const coverage = coverageDays(i.current_stock, consumed30);
      const tracking = i.current_stock !== null && i.current_stock !== undefined;
      const alert = !!(i.active && tracking && (Number(i.current_stock) <= Number(i.min_stock || 0) || (coverage !== null && coverage <= 2)));
      return {
        ...i,
        category: normalizeIngredientCategory(i.category, i.name),
        current_stock: tracking ? Number(i.current_stock) : null,
        min_stock: Number(i.min_stock || 0),
        cost_cents_per_unit: Number(i.cost_cents_per_unit || 0),
        tracking,
        consumed_30d: consumed30,
        coverage_days: coverage === null ? null : Math.round(coverage * 10) / 10,
        alert,
        suggested_qty: alert ? suggestedPurchaseQty({ currentStock: i.current_stock, minStock: i.min_stock, consumedLast30Days: consumed30 }) : 0,
      };
    });
    const recipesByProduct = new Map();
    for (const r of recipes.rows) {
      if (!recipesByProduct.has(r.product_id)) recipesByProduct.set(r.product_id, []);
      recipesByProduct.get(r.product_id).push({
        ingredient_id: r.ingredient_id, ingredient_name: r.ingredient_name, ingredient_category: normalizeIngredientCategory(r.ingredient_category, r.ingredient_name),
        unit: r.unit, quantity: Number(r.quantity),
        cost_cents: Math.round(Number(r.quantity) * Number(r.cost_cents_per_unit || 0)),
      });
    }
    const productRows = products.rows.map((prod) => {
      const recipe = recipesByProduct.get(prod.id) || [];
      const cost = recipe.reduce((sum, line) => sum + line.cost_cents, 0);
      return {
        ...prod, recipe,
        recipe_cost_cents: recipe.length ? cost : null,
        margin_cents: recipe.length ? prod.price_cents - cost : null,
        margin_percent: recipe.length && prod.price_cents > 0
          ? Math.round(((prod.price_cents - cost) / prod.price_cents) * 1000) / 10 : null,
      };
    });
    const finance = { month_key: month, purchases_cents: 0, cmv_cents: 0, losses_cents: 0, adjustments_cents: 0, movements: movements.rows.length };
    for (const m of movements.rows) {
      if (m.type === 'purchase') finance.purchases_cents += Number(m.total_cost_cents) || 0;
      if (m.type === 'sale' || m.type === 'return') finance.cmv_cents += Number(m.total_cost_cents) || 0;
      if (m.type === 'loss') finance.losses_cents += Math.abs(Number(m.total_cost_cents) || 0);
      if (m.type === 'adjustment' || m.type === 'initial') finance.adjustments_cents += Number(m.total_cost_cents) || 0;
    }
    const months = [...new Set([month, ...monthRows.rows.map((r) => r.month_key)])].sort().reverse();
    res.json({
      enabled: String(settings.ingredient_stock_enabled) === 'true',
      categories: INGREDIENT_CATEGORIES,
      month_key: month, months,
      ingredients: ingredientRows,
      alerts: ingredientRows.filter((i) => i.alert),
      shopping_list: ingredientRows.filter((i) => i.alert && i.suggested_qty > 0),
      products: productRows,
      purchases: purchases.rows,
      movements: movements.rows.map((m) => ({ ...m, quantity_delta: Number(m.quantity_delta) })),
      finance,
    });
  } catch (e) {
    console.error('[estoque] erro ao carregar inventário', e.message);
    res.status(500).json({ error: 'Não foi possível carregar o estoque de insumos.' });
  }
});

app.post('/api/admin/inventory/toggle', requireAdmin, async (req, res) => {
  const enabled = !!(req.body && req.body.enabled);
  await pool.query(
    "INSERT INTO settings(key, value) VALUES('ingredient_stock_enabled',$1) ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value",
    [enabled ? 'true' : 'false']);
  res.json({ ok: true, enabled });
});

app.post('/api/admin/ingredients', requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    const unit = String(b.unit || 'un').trim().slice(0, 20) || 'un';
    if (!name) return res.status(400).json({ error: 'Informe o nome do insumo.' });
    const minStock = Math.max(0, Number(b.min_stock) || 0);
    const cost = Math.max(0, Number(b.cost_cents_per_unit) || 0);
    const supplier = String(b.supplier || '').trim().slice(0, 120);
    const category = normalizeIngredientCategory(b.category, name);
    const initial = numOrNull(b.initial_stock);
    if (initial !== null && (!Number.isFinite(initial) || initial < 0)) {
      return res.status(400).json({ error: 'Saldo inicial inválido.' });
    }
    if (b.id) {
      const found = await pool.query('SELECT * FROM ingredients WHERE id = $1', [b.id]);
      if (!found.rows.length) return res.status(404).json({ error: 'Insumo não encontrado.' });
      const current = found.rows[0];
      const { rows } = await pool.query(
        `UPDATE ingredients SET name=$2, unit=$3, min_stock=$4, cost_cents_per_unit=$5,
           supplier=$6, category=$7, active=$8, updated_at=CURRENT_TIMESTAMP WHERE id=$1 RETURNING *`,
        [b.id, name, unit, minStock, cost, supplier, category, b.active !== false]);
      let ingredient = rows[0];
      if (initial !== null && (current.current_stock === null || current.current_stock === undefined)) {
        const upd = await pool.query(
          'UPDATE ingredients SET current_stock=$2, updated_at=CURRENT_TIMESTAMP WHERE id=$1 RETURNING *',
          [b.id, initial]);
        ingredient = upd.rows[0];
        await pool.query(
          `INSERT INTO stock_movements(ingredient_id, type, quantity_delta, unit_cost_cents,
             total_cost_cents, note, month_key) VALUES($1,'initial',$2,$3,$4,$5,$6)`,
          [b.id, initial, cost, Math.round(initial * cost), 'Saldo inicial lançado pelo dono', monthKeySaoPaulo()]);
      }
      return res.json({ ok: true, ingredient });
    }
    const { rows } = await pool.query(
      `INSERT INTO ingredients(name, unit, current_stock, min_stock, cost_cents_per_unit, supplier, category, active)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [name, unit, initial, minStock, cost, supplier, category, b.active !== false]);
    if (initial !== null) {
      await pool.query(
        `INSERT INTO stock_movements(ingredient_id, type, quantity_delta, unit_cost_cents,
           total_cost_cents, note, month_key) VALUES($1,'initial',$2,$3,$4,$5,$6)`,
        [rows[0].id, initial, cost, Math.round(initial * cost), 'Saldo inicial lançado pelo dono', monthKeySaoPaulo()]);
    }
    res.json({ ok: true, ingredient: rows[0] });
  } catch (e) {
    if (e.code === '23505') return res.status(400).json({ error: 'Já existe um insumo com esse nome.' });
    res.status(500).json({ error: 'Não foi possível salvar o insumo.' });
  }
});

app.post('/api/admin/products/:id/recipe', requireAdmin, async (req, res) => {
  try {
    const productId = Number(req.params.id);
    const lines = Array.isArray(req.body && req.body.lines) ? req.body.lines : [];
    const clean = [];
    const seen = new Set();
    for (const line of lines) {
      const ingredientId = Number(line.ingredient_id);
      const quantity = Number(line.quantity);
      if (!ingredientId || !Number.isFinite(quantity) || quantity <= 0 || seen.has(ingredientId)) continue;
      seen.add(ingredientId);
      clean.push({ ingredientId, quantity });
    }
    const product = await pool.query('SELECT id FROM products WHERE id = $1', [productId]);
    if (!product.rows.length) return res.status(404).json({ error: 'Produto não encontrado.' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM product_recipes WHERE product_id = $1', [productId]);
      for (const line of clean) {
        await client.query(
          'INSERT INTO product_recipes(product_id, ingredient_id, quantity) VALUES($1,$2,$3)',
          [productId, line.ingredientId, line.quantity]);
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { client.release(); }
    res.json({ ok: true, lines: clean.length });
  } catch (e) {
    res.status(500).json({ error: 'Não foi possível salvar a ficha técnica.' });
  }
});

app.post('/api/admin/stock-purchases', requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const items = Array.isArray(b.items) ? b.items : [];
    const clean = items.map((it) => ({
      ingredientId: Number(it.ingredient_id),
      quantity: Number(it.quantity),
      totalCents: Math.max(0, Math.round(Number(it.total_cents) || 0)),
      unitCostCents: it.unit_cost_cents === undefined || it.unit_cost_cents === null || it.unit_cost_cents === ''
        ? null : Math.max(0, Number(it.unit_cost_cents) || 0),
    })).filter((it) => it.ingredientId && Number.isFinite(it.quantity) && it.quantity > 0);
    if (!clean.length) return res.status(400).json({ error: 'Informe ao menos um insumo comprado com quantidade.' });
    const invoiceUrl = String(b.invoice_url || '').trim().slice(0, 500);
    if (invoiceUrl && !/^https?:\/\//i.test(invoiceUrl)) {
      return res.status(400).json({ error: 'Link da nota inválido — use um endereço https://…' });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const totalCents = clean.reduce((sum, it) => sum + (it.totalCents || Math.round(it.quantity * (it.unitCostCents || 0))), 0);
      const purchase = await client.query(
        `INSERT INTO stock_purchases(supplier, invoice_key, invoice_url, total_cents, notes, month_key)
         VALUES($1,$2,$3,$4,$5,$6) RETURNING *`,
        [String(b.supplier || '').trim().slice(0, 120),
         String(b.invoice_key || '').trim().slice(0, 120), invoiceUrl, totalCents,
         String(b.notes || '').trim().slice(0, 500), monthKeySaoPaulo()]);
      for (const it of clean) {
        const found = await client.query('SELECT * FROM ingredients WHERE id = $1 FOR UPDATE', [it.ingredientId]);
        if (!found.rows.length) throw Object.assign(new Error('Insumo da compra não encontrado.'), { status: 400 });
        const ingredient = found.rows[0];
        const lineTotal = it.totalCents || Math.round(it.quantity * (it.unitCostCents || 0));
        const unitCost = it.unitCostCents !== null ? it.unitCostCents
          : (it.quantity > 0 ? lineTotal / it.quantity : Number(ingredient.cost_cents_per_unit) || 0);
        const before = ingredient.current_stock === null || ingredient.current_stock === undefined
          ? null : Number(ingredient.current_stock);
        const after = (before === null ? 0 : before) + it.quantity;
        let newCost = Number(ingredient.cost_cents_per_unit) || 0;
        if (unitCost > 0) {
          newCost = before !== null && before > 0 && newCost > 0
            ? ((before * newCost) + (it.quantity * unitCost)) / (before + it.quantity)
            : unitCost;
        }
        await client.query(
          `UPDATE ingredients SET current_stock=$2, cost_cents_per_unit=$3,
             supplier=CASE WHEN $4 <> '' THEN $4 ELSE supplier END,
             active=TRUE, updated_at=CURRENT_TIMESTAMP WHERE id=$1`,
          [it.ingredientId, after, newCost, String(b.supplier || '').trim().slice(0, 120)]);
        await client.query(
          `INSERT INTO stock_movements(ingredient_id, purchase_id, type, quantity_delta,
             unit_cost_cents, total_cost_cents, note, month_key)
           VALUES($1,$2,'purchase',$3,$4,$5,$6,$7)`,
          [it.ingredientId, purchase.rows[0].id, it.quantity, unitCost, lineTotal,
           String(b.invoice_key || '').trim()
             ? `Compra registrada com chave/link da nota: ${String(b.invoice_key).trim().slice(0, 80)}`
             : 'Entrada de compra lançada pelo dono',
           monthKeySaoPaulo()]);
      }
      await client.query('COMMIT');
      res.json({ ok: true, purchase: purchase.rows[0] });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { client.release(); }
  } catch (e) {
    res.status(e.status || 500).json({ error: e.message || 'Não foi possível registrar a compra.' });
  }
});

app.post('/api/admin/stock-movements', requireAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const ingredientId = Number(b.ingredient_id);
    const type = String(b.type || '');
    if (!ingredientId || !['loss', 'adjustment'].includes(type)) {
      return res.status(400).json({ error: 'Informe insumo e tipo (perda ou contagem).' });
    }
    const found = await pool.query('SELECT * FROM ingredients WHERE id = $1', [ingredientId]);
    if (!found.rows.length) return res.status(404).json({ error: 'Insumo não encontrado.' });
    const ingredient = found.rows[0];
    const before = ingredient.current_stock === null || ingredient.current_stock === undefined
      ? null : Number(ingredient.current_stock);
    let delta;
    let note = String(b.note || '').trim().slice(0, 500);
    if (type === 'loss') {
      const qty = Number(b.quantity);
      if (!Number.isFinite(qty) || qty <= 0) return res.status(400).json({ error: 'Informe a quantidade perdida.' });
      if (before === null) return res.status(400).json({ error: 'Lance o saldo inicial desse insumo antes de registrar perda.' });
      delta = -qty;
      note = note || 'Perda/quebra lançada pelo dono';
    } else {
      const counted = Number(b.counted_stock);
      if (!Number.isFinite(counted) || counted < 0) return res.status(400).json({ error: 'Informe a quantidade contada.' });
      delta = counted - (before === null ? 0 : before);
      note = note || (before === null ? 'Saldo inicial por contagem' : 'Ajuste de contagem');
      if (delta === 0 && before !== null) return res.json({ ok: true, unchanged: true });
    }
    const unitCost = Number(ingredient.cost_cents_per_unit) || 0;
    const totalCost = type === 'loss'
      ? Math.round(Math.abs(delta) * unitCost)
      : Math.round(delta * unitCost);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `UPDATE ingredients SET current_stock = COALESCE(current_stock,0) + $2,
           updated_at=CURRENT_TIMESTAMP WHERE id=$1`, [ingredientId, delta]);
      const movement = await client.query(
        `INSERT INTO stock_movements(ingredient_id, type, quantity_delta, unit_cost_cents,
           total_cost_cents, note, month_key) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [ingredientId, before === null && type === 'adjustment' ? 'initial' : type,
         delta, unitCost, totalCost, note, monthKeySaoPaulo()]);
      await client.query('COMMIT');
      res.json({ ok: true, movement: movement.rows[0] });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally { client.release(); }
  } catch (e) {
    res.status(500).json({ error: 'Não foi possível registrar a movimentação.' });
  }
});

// ---------- exportação CSV (backup do dono, só admin) ----------
function sendCsv(res, filename, rows) {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(toCsv(rows));
}
const moneyCsv = (cents) => cents === null || cents === undefined ? '' : (Number(cents) / 100).toFixed(2).replace('.', ',');
app.get('/api/admin/export/orders.csv', requireAdmin, async (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : null;
  const { rows } = await pool.query('SELECT * FROM orders ORDER BY id DESC LIMIT 5000');
  const filtered = rows.filter((o) => {
    if (!month) return true;
    const d = new Date(o.created_at);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}` === month;
  });
  sendCsv(res, `pancho-pedidos${month ? '-' + month : ''}.csv`, [
    ['pedido', 'data', 'cliente', 'telefone', 'endereco', 'itens', 'subtotal', 'taxa_entrega', 'desconto_pontos', 'total', 'pagamento', 'pix_confirmado', 'status', 'observacoes'],
    ...filtered.map((o) => [o.id, new Date(o.created_at).toLocaleString('pt-BR'), o.customer_name, o.customer_phone, o.address_text,
      JSON.parse(o.items_json || '[]').map((i) => `${i.qty}x ${i.name}`).join(' | '),
      moneyCsv(o.subtotal_cents), moneyCsv(o.delivery_fee_cents), moneyCsv(o.points_discount_cents), moneyCsv(o.total_cents),
      o.payment_method, o.pix_confirmed ? 'sim' : 'nao', o.status, o.notes || '']),
  ]);
});
app.get('/api/admin/export/customers.csv', requireAdmin, async (req, res) => {
  const { rows } = await pool.query(`SELECT c.*, GREATEST(0, COALESCE((SELECT SUM(pl.points) FROM points_ledger pl WHERE pl.customer_id = c.id AND (pl.expires_at IS NULL OR pl.expires_at > NOW() OR pl.points < 0)), 0))::int AS points_balance FROM customers c ORDER BY c.name`);
  sendCsv(res, 'pancho-clientes.csv', [
    ['id', 'nome', 'telefone', 'email', 'rua', 'numero', 'bairro', 'cidade', 'pontos', 'observacoes', 'promocao', 'cadastro'],
    ...rows.map((c) => [c.id, c.name, c.phone || '', c.email || '', c.street || '', c.number || '', c.neighbourhood || '', c.city || '', c.points_balance || 0, c.notes || '', c.promotion_note || '', c.created_at ? new Date(c.created_at).toLocaleString('pt-BR') : '']),
  ]);
});
app.get('/api/admin/export/finance.csv', requireAdmin, async (req, res) => {
  const month = /^\d{4}-\d{2}$/.test(String(req.query.month || '')) ? String(req.query.month) : null;
  const { rows } = await pool.query("SELECT * FROM orders WHERE status <> 'cancelled' ORDER BY created_at ASC LIMIT 5000");
  const byMonth = {};
  for (const o of rows) {
    const d = new Date(o.created_at);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    if (month && key !== month) continue;
    byMonth[key] = byMonth[key] || { orders: 0, revenue: 0, fees: 0, discounts: 0, pix: 0, cash: 0, card: 0 };
    const m = byMonth[key];
    m.orders++; m.revenue += o.total_cents; m.fees += o.delivery_fee_cents || 0; m.discounts += o.points_discount_cents || 0;
    if (['pix', 'cash', 'card'].includes(o.payment_method)) m[o.payment_method] += o.total_cents;
  }
  sendCsv(res, `pancho-financeiro${month ? '-' + month : ''}.csv`, [
    ['mes', 'pedidos', 'faturamento', 'ticket_medio', 'taxas_entrega', 'desconto_pontos', 'pix', 'dinheiro', 'cartao_maquininha'],
    ...Object.entries(byMonth).sort().map(([key, m]) => [key, m.orders, moneyCsv(m.revenue), moneyCsv(m.orders ? Math.round(m.revenue / m.orders) : 0), moneyCsv(m.fees), moneyCsv(m.discounts), moneyCsv(m.pix), moneyCsv(m.cash), moneyCsv(m.card)]),
  ]);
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
  await seedIngredientsOnce();
  // Migração única da regra sugerida de pontos: 5% -> 2%, só se ainda estiver
  // exatamente no padrão antigo e desativado. Regra escolhida pelo dono fica.
  const flag = await pool.query("SELECT value FROM settings WHERE key = 'points_rule_v2'");
  if (!flag.rows.length) {
    const cur = await getSettings();
    if (String(cur.points_enabled) !== 'true' && Number(cur.points_discount_cents_per_point) === 5 && Number(cur.points_min_redeem) === 100) {
      for (const [k, v] of Object.entries({ points_discount_cents_per_point: '2', points_min_redeem: '200', points_validity_days: '180', points_max_discount_percent: '10' })) {
        await pool.query('INSERT INTO settings(key, value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value', [k, v]);
      }
    }
    await pool.query("INSERT INTO settings(key, value) VALUES('points_rule_v2','true') ON CONFLICT(key) DO NOTHING");
  }
  // Faixas de entrega são decisão do dono no painel. Nenhuma migração
  // apaga, fecha ou recria faixa já salva: se ele quiser entregar acima
  // de 20 km, basta adicionar faixa maior/aberta e salvar; se quiser
  // parar em qualquer km, fecha a última faixa nesse limite.
  await expireUnpaidPixOrders().catch(() => {});
  setInterval(() => expireUnpaidPixOrders().catch(() => {}), 60000).unref();
  app.listen(PORT, () => console.log(`Pancho rodando na porta ${PORT}`));
}).catch((e) => { console.error('Falha ao iniciar o banco:', e); process.exit(1); });
