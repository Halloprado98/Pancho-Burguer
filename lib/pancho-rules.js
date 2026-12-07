// Regras puras da Pancho, separadas para teste sem banco/rede.
const crypto = require('crypto');

const MIN_NEW_PASSWORD_LENGTH = 8;
const validNewPassword = (password) => String(password || '').length >= MIN_NEW_PASSWORD_LENGTH;

function pointsCashbackPercent(cfg) {
  return Math.max(0, Number(cfg.per_real) || 0) * Math.max(0, Number(cfg.discount_cents_per_point) || 0);
}
function pointsRedemption({ subtotalCents, balance, wanted, cfg }) {
  if (!cfg || !cfg.enabled || cfg.discount_cents_per_point <= 0) return { discountCents: 0, pointsRedeemed: 0 };
  const usable = Math.min(Math.max(0, Math.round(Number(wanted) || 0)), Math.max(0, Math.round(Number(balance) || 0)));
  if (usable < Math.max(1, cfg.min_redeem || 0)) return { discountCents: 0, pointsRedeemed: 0 };
  const capPercent = Math.min(100, Math.max(0, Number(cfg.max_discount_percent ?? 10) || 0));
  const capCents = Math.floor(Math.max(0, subtotalCents) * capPercent / 100);
  const discountCents = Math.min(Math.max(0, subtotalCents), capCents, usable * cfg.discount_cents_per_point);
  return {
    discountCents,
    pointsRedeemed: discountCents > 0 ? Math.ceil(discountCents / cfg.discount_cents_per_point) : 0,
  };
}

function loginLockMinutes(failures) {
  if (failures >= 20) return 60;
  if (failures >= 12) return 15;
  if (failures >= 8) return 5;
  if (failures >= 5) return 1;
  return 0;
}

function verifyMercadoPagoSignature({ signatureHeader, requestId, dataId, secret }) {
  if (!secret) return true;
  const parts = {};
  for (const piece of String(signatureHeader || '').split(',')) {
    const i = piece.indexOf('=');
    if (i > 0) parts[piece.slice(0, i).trim()] = piece.slice(i + 1).trim();
  }
  if (!parts.ts || !parts.v1) return false;
  let manifest = '';
  if (dataId !== undefined && dataId !== null && String(dataId) !== '') manifest += `id:${dataId};`;
  if (requestId) manifest += `request-id:${requestId};`;
  manifest += `ts:${parts.ts};`;
  const expected = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(parts.v1).toLowerCase());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function pixPaymentMatchesOrder(order, payment) {
  if (!order || !payment) return false;
  const ref = String(payment.external_reference || '');
  const metaOrder = payment.metadata && (payment.metadata.order_id || payment.metadata.orderId);
  if (ref !== `pancho-order-${order.id}` && String(metaOrder || '') !== String(order.id)) return false;
  if (payment.payment_method_id && payment.payment_method_id !== 'pix') return false;
  const amountCents = Math.round(Number(payment.transaction_amount) * 100);
  return Number.isFinite(amountCents) && amountCents === Number(order.total_cents);
}

function dateOnly(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const str = String(value);
  const m = str.match(/\d{4}-\d{2}-\d{2}/);
  return m ? m[0] : str.slice(0, 10);
}
function productAvailable(product, today) {
  if (!product || product.active === false) return false;
  if (today && dateOnly(product.sold_out_date) === today) return false;
  if (product.stock_quantity !== null && product.stock_quantity !== undefined && Number(product.stock_quantity) <= 0) return false;
  return true;
}
function estimatedMinutes({ prepMinutes, routeMinutes, pickup } = {}) {
  const prep = Math.min(180, Math.max(5, Math.round(Number(prepMinutes) || 25)));
  const route = pickup ? 0 : Math.max(0, Math.round(Number(routeMinutes) || 0));
  const min = prep + route;
  const max = min + (route > 0 ? 15 : 10);
  return { min, max, label: `${min}–${max} min` };
}
function requiredMinOrderCents({ deliveryType, routeKm, minOrderCents, minOrderFarCents, minOrderFarKm } = {}) {
  let required = Math.max(0, Math.round(Number(minOrderCents) || 0));
  const far = Math.max(0, Math.round(Number(minOrderFarCents) || 0));
  const threshold = Math.max(0, Number(minOrderFarKm ?? 15) || 0);
  if (deliveryType !== 'pickup' && far > 0 && routeKm !== null && routeKm !== undefined && Number(routeKm) >= threshold) {
    required = Math.max(required, far);
  }
  return required;
}
function csvCell(value) {
  let str = value === null || value === undefined ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(str)) str = "'" + str;
  return '"' + str.replace(/"/g, '""') + '"';
}
function toCsv(rows) {
  return '\uFEFF' + rows.map((row) => row.map(csvCell).join(';')).join('\r\n') + '\r\n';
}

function receiptWidthMm(value) {
  return Number(value) === 58 ? 58 : 80;
}

module.exports = {
  MIN_NEW_PASSWORD_LENGTH,
  validNewPassword,
  pointsCashbackPercent,
  pointsRedemption,
  loginLockMinutes,
  verifyMercadoPagoSignature,
  pixPaymentMatchesOrder,
  receiptWidthMm,
  productAvailable,
  estimatedMinutes,
  requiredMinOrderCents,
  csvCell,
  toCsv,
};
