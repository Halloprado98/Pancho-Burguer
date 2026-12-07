const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const {
  validNewPassword, pointsCashbackPercent, pointsRedemption, loginLockMinutes,
  verifyMercadoPagoSignature, pixPaymentMatchesOrder, receiptWidthMm, productAvailable, estimatedMinutes, requiredMinOrderCents, toCsv,
} = require('../lib/pancho-rules');

test('senha nova mínima de 8, antiga curta não é validada aqui', () => {
  assert.equal(validNewPassword('1234567'), false);
  assert.equal(validNewPassword('12345678'), true);
});

test('pontos novo padrão = 2% e teto de 10% do subtotal', () => {
  const cfg = { enabled: true, per_real: 1, discount_cents_per_point: 2, min_redeem: 200, max_discount_percent: 10 };
  assert.equal(pointsCashbackPercent(cfg), 2);
  // R$60 gastos -> 60 pontos -> R$1,20 futuro (não R$60, nem R$3 da regra antiga)
  assert.equal(60 * cfg.discount_cents_per_point, 120);
  const r = pointsRedemption({ subtotalCents: 6000, balance: 10000, wanted: 10000, cfg });
  assert.equal(r.discountCents, 600); // teto 10%
  assert.equal(r.pointsRedeemed, 300);
  assert.equal(pointsRedemption({ subtotalCents: 6000, balance: 199, wanted: 199, cfg }).discountCents, 0);
});

test('trava de login progressiva', () => {
  assert.equal(loginLockMinutes(4), 0);
  assert.equal(loginLockMinutes(5), 1);
  assert.equal(loginLockMinutes(8), 5);
  assert.equal(loginLockMinutes(12), 15);
  assert.equal(loginLockMinutes(20), 60);
});

test('assinatura Mercado Pago', () => {
  const secret = 'segredo-teste';
  const ts = '1704908010';
  const manifest = `id:123;request-id:req-1;ts:${ts};`;
  const v1 = crypto.createHmac('sha256', secret).update(manifest).digest('hex');
  assert.equal(verifyMercadoPagoSignature({ signatureHeader: `ts=${ts},v1=${v1}`, requestId: 'req-1', dataId: '123', secret }), true);
  assert.equal(verifyMercadoPagoSignature({ signatureHeader: `ts=${ts},v1=${v1}`, requestId: 'req-1', dataId: '999', secret }), false);
});

test('pagamento Pix só casa com pedido e valor exatos', () => {
  const order = { id: 42, total_cents: 8000 };
  assert.equal(pixPaymentMatchesOrder(order, { external_reference: 'pancho-order-42', payment_method_id: 'pix', transaction_amount: 80 }), true);
  assert.equal(pixPaymentMatchesOrder(order, { external_reference: 'pancho-order-42', payment_method_id: 'pix', transaction_amount: 79.99 }), false);
  assert.equal(pixPaymentMatchesOrder(order, { external_reference: 'pancho-order-43', payment_method_id: 'pix', transaction_amount: 80 }), false);
});

test('largura da comanda', () => {
  assert.equal(receiptWidthMm(58), 58);
  assert.equal(receiptWidthMm('58'), 58);
  assert.equal(receiptWidthMm(80), 80);
  assert.equal(receiptWidthMm(999), 80);
});

test('estoque simples e esgotado hoje', () => {
  assert.equal(productAvailable({ active: true, stock_quantity: null }, '2026-12-07'), true);
  assert.equal(productAvailable({ active: true, stock_quantity: 0 }, '2026-12-07'), false);
  assert.equal(productAvailable({ active: true, stock_quantity: 3, sold_out_date: '2026-12-07' }, '2026-12-07'), false);
  assert.equal(productAvailable({ active: true, stock_quantity: 3, sold_out_date: '2026-12-06' }, '2026-12-07'), true);
  assert.equal(productAvailable({ active: false, stock_quantity: 3 }, '2026-12-07'), false);
});

test('tempo estimado é faixa aproximada', () => {
  assert.deepEqual(estimatedMinutes({ prepMinutes: 25, pickup: true }), { min: 25, max: 35, label: '25–35 min' });
  assert.deepEqual(estimatedMinutes({ prepMinutes: 25, routeMinutes: 17 }), { min: 42, max: 57, label: '42–57 min' });
});

test('pedido mínimo desligado por padrão e longe configurável', () => {
  assert.equal(requiredMinOrderCents({ routeKm: 30 }), 0);
  assert.equal(requiredMinOrderCents({ routeKm: 10, minOrderCents: 3000, minOrderFarCents: 9000, minOrderFarKm: 15 }), 3000);
  assert.equal(requiredMinOrderCents({ routeKm: 18, minOrderCents: 3000, minOrderFarCents: 9000, minOrderFarKm: 15 }), 9000);
  assert.equal(requiredMinOrderCents({ deliveryType: 'pickup', routeKm: 30, minOrderCents: 3000, minOrderFarCents: 9000 }), 3000);
});

test('CSV escapa aspas e fórmula', () => {
  const csv = toCsv([['nome', 'obs'], ['=perigo', 'a"b;c']]);
  assert.ok(csv.includes("\"'=perigo\""));
  assert.ok(csv.includes('"a""b;c"'));
});
