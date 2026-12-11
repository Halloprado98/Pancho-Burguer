const test = require('node:test');
const assert = require('node:assert');
const { INGREDIENT_SEED, categoryForIngredient, normalizeIngredientCategory, recipeForProduct, monthKeySaoPaulo, coverageDays, suggestedPurchaseQty } = require('../lib/inventory');

test('ficha inicial do burger usa pão, hambúrguer e ingredientes da descrição', () => {
  const recipe = recipeForProduct({
    name: 'Bacon Burguer', category: 'Hambúrgueres',
    description: 'Pão brioche, cebola caramelizada, hambúrguer gourmet, molho cheddar, bacon, maionese verde e batatas fritas.',
  });
  const byName = Object.fromEntries(recipe.map((l) => [l.ingredient, l.quantity]));
  assert.strictEqual(byName['Pão brioche'], 1);
  assert.strictEqual(byName['Hambúrguer gourmet'], 1);
  assert.strictEqual(byName.Bacon, 30);
  assert.strictEqual(byName['Batata palito'], 100);
});

test('double e combo galera escalam a ficha', () => {
  const dbl = recipeForProduct({ name: 'Double Burguer', category: 'Hambúrgueres', description: '2 hambúrgueres gourmet, queijo e batatas fritas.' });
  assert.strictEqual(dbl.find((l) => l.ingredient === 'Hambúrguer gourmet').quantity, 2);
  const combo = recipeForProduct({ name: 'Combo pra Galera', category: 'Combos', description: "10x Especiais Kid's + 1 Guaraná 2L." });
  assert.strictEqual(combo.find((l) => l.ingredient === 'Pão brioche').quantity, 10);
  assert.strictEqual(combo.find((l) => l.ingredient === 'Guaraná 2L').quantity, 1);
});

test('mês, cobertura e sugestão de compra', () => {
  assert.strictEqual(monthKeySaoPaulo(new Date('2026-12-08T02:30:00Z')), '2026-12');
  assert.strictEqual(coverageDays(null, 300), null);
  assert.strictEqual(coverageDays(20, 300), 2);
  assert.strictEqual(suggestedPurchaseQty({ currentStock: 10, minStock: 15, consumedLast30Days: 300 }), 60);
});

test('categorias de insumo classificam seed e nomes comuns', () => {
  assert.strictEqual(categoryForIngredient('Pão brioche'), 'paes');
  assert.strictEqual(categoryForIngredient('Hambúrguer gourmet'), 'proteinas');
  assert.strictEqual(categoryForIngredient('Costelinha suína BBQ'), 'proteinas');
  assert.strictEqual(categoryForIngredient('Queijo fatiado'), 'queijos');
  assert.strictEqual(categoryForIngredient('Alface'), 'hortifruti');
  assert.strictEqual(categoryForIngredient('Batata palito'), 'acompanhamentos');
  assert.strictEqual(categoryForIngredient('Maionese verde'), 'molhos');
  assert.strictEqual(categoryForIngredient('Guaraná 2L'), 'bebidas');
  assert.strictEqual(categoryForIngredient('Caixa para lanche'), 'embalagens');
  assert.strictEqual(normalizeIngredientCategory('bebidas', 'Pão brioche'), 'bebidas');
  assert.strictEqual(normalizeIngredientCategory('', 'Pão brioche'), 'paes');
  assert.ok(INGREDIENT_SEED.every(([name]) => categoryForIngredient(name) !== 'outros'));
});
