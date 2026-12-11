// Regras puras do estoque de insumos: seed de fichas técnicas e cálculos.
// O saldo inicial NÃO é inventado aqui: ingrediente nasce sem saldo lançado
// (current_stock NULL) e só passa a baixar/alertar depois que o dono lança
// saldo inicial ou uma compra e ativa o controle no painel.

const INGREDIENT_SEED = [
  ['Pão brioche', 'un', 20], ['Pão de dog', 'un', 20],
  ['Hambúrguer gourmet', 'un', 15], ['Salsicha', 'un', 30],
  ['Queijo fatiado', 'fatia', 30], ['Molho cheddar', 'g', 500],
  ['Bacon', 'g', 500], ['Calabresa', 'g', 500],
  ['Frango desfiado', 'g', 500], ['Costelinha suína BBQ', 'g', 500],
  ['Coração', 'g', 500], ['Ovo', 'un', 12],
  ['Alface', 'g', 300], ['Tomate', 'g', 500],
  ['Cebola roxa', 'g', 300], ['Cebola caramelizada', 'g', 300],
  ['Anéis de cebola', 'un', 20], ['Batata palito', 'g', 2000],
  ['Batata rústica', 'g', 1000], ['Aipim', 'g', 1000],
  ['Maionese verde', 'g', 500], ['Maionese chipotle', 'g', 300],
  ['Cream cheese', 'g', 300], ['Ketchup', 'g', 300],
  ['Barbecue', 'g', 300], ['Sweet chilli', 'g', 200],
  ['Picles', 'g', 200], ['Vinagrete', 'g', 500],
  ['Batata palha', 'g', 300], ['Requeijão', 'g', 300],
  ['Peito de frango empanado', 'g', 600], ['Massa de pastel', 'un', 20],
  ['Açaí', 'g', 1000], ['Cupuaçu', 'g', 1000], ['Sorvete', 'g', 1000],
  ['Guaraná 2L', 'un', 6],
];

const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

const INGREDIENT_CATEGORIES = [
  { id: 'paes', label: 'Pães', icon: '🍞', color: '#b7791f' },
  { id: 'proteinas', label: 'Proteínas', icon: '🥩', color: '#a63d2f' },
  { id: 'queijos', label: 'Queijos e laticínios', icon: '🧀', color: '#c49002' },
  { id: 'hortifruti', label: 'Hortifruti', icon: '🥬', color: '#5f7d4f' },
  { id: 'acompanhamentos', label: 'Acompanhamentos', icon: '🍟', color: '#b4552d' },
  { id: 'molhos', label: 'Molhos e temperos', icon: '🥫', color: '#8f5a2b' },
  { id: 'bebidas', label: 'Bebidas', icon: '🥤', color: '#3f7d8c' },
  { id: 'embalagens', label: 'Embalagens', icon: '📦', color: '#7a6a58' },
  { id: 'outros', label: 'Outros', icon: '🧺', color: '#6b7c5e' },
];

function categoryForIngredient(name) {
  const n = norm(name);
  const has = (...words) => words.some((w) => n.includes(norm(w)));
  if (has('embalagem', 'caixa', 'saco', 'papel manteiga', 'guardanapo', 'copo descartavel', 'tampa', 'canudo', 'sacola')) return 'embalagens';
  if (has('pao', 'brioche', 'massa de pastel', 'tortilha', 'wrap')) return 'paes';
  if (has('guarana', 'coca', 'refrigerante', 'suco', 'agua', 'cerveja', 'energetico', 'cha ', 'soda', 'milk shake', 'milkshake')) return 'bebidas';
  if (has('costelinha', 'vinagrete')) return has('costelinha') ? 'proteinas' : 'hortifruti';
  if (has('molho', 'maionese', 'ketchup', 'barbecue', 'bbq', 'sweet chilli', 'mostarda', 'tempero', 'sal ', 'pimenta', 'shoyu', 'vinagre')) return 'molhos';
  if (has('queijo', 'cheddar fatiado', 'cream cheese', 'requeijao', 'leite', 'creme de leite', 'manteiga', 'mussarela', 'parmesao', 'catupiry')) return 'queijos';
  if (has('hamburguer', 'carne', 'salsicha', 'bacon', 'calabresa', 'frango', 'costelinha', 'coracao', 'ovo', 'peixe', 'camarao', 'presunto', 'linguica', 'pernil', 'file')) return 'proteinas';
  if (has('alface', 'tomate', 'cebola roxa', 'cebola caramelizada', 'picles', 'vinagrete', 'rucula', 'cenoura', 'pepino', 'milho', 'ervilha', 'cheiro verde', 'coentro', 'salsinha')) return 'hortifruti';
  if (has('batata', 'aipim', 'mandioca', 'aneis de cebola', 'onion', 'nugget', 'farofa', 'acai', 'cupuacu', 'sorvete', 'banana', 'morango', 'granola', 'leite ninho', 'pacoca')) return 'acompanhamentos';
  return 'outros';
}

function normalizeIngredientCategory(category, name) {
  const wanted = norm(category).trim();
  if (INGREDIENT_CATEGORIES.some((c) => c.id === wanted)) return wanted;
  const byLabel = INGREDIENT_CATEGORIES.find((c) => norm(c.label) === wanted);
  return byLabel ? byLabel.id : categoryForIngredient(name);
}

function recipeForProduct(product) {
  const name = norm(product && product.name);
  const desc = norm(product && product.description);
  const cat = norm(product && product.category);
  const text = `${name} ${desc}`;
  const r = new Map();
  const add = (ingredient, qty) => r.set(ingredient, (r.get(ingredient) || 0) + qty);
  const has = (...words) => words.some((w) => text.includes(norm(w)));

  if (name.includes('combo sexta tropical')) {
    add('Pão brioche', 2); add('Hambúrguer gourmet', 2); add('Queijo fatiado', 2);
    add('Alface', 40); add('Tomate', 60); add('Cebola roxa', 40); add('Picles', 40);
    add('Maionese verde', 60); add('Ketchup', 30); add('Batata palito', 500); add('Anéis de cebola', 8);
    return [...r.entries()].map(([ingredient, quantity]) => ({ ingredient, quantity }));
  }
  if (name.includes('combo pra galera')) {
    add('Pão brioche', 10); add('Hambúrguer gourmet', 10); add('Queijo fatiado', 10);
    add('Maionese verde', 200); add('Ketchup', 150); add('Guaraná 2L', 1);
    return [...r.entries()].map(([ingredient, quantity]) => ({ ingredient, quantity }));
  }

  if (cat.includes('hamburguer')) {
    add('Pão brioche', 1);
    add('Hambúrguer gourmet', has('2 hamburgueres', '2 hambúrgueres') ? 2 : 1);
    if (has('batata frita', 'batatas fritas')) add('Batata palito', 100);
  } else if (cat.includes('dog')) {
    add('Pão de dog', 1); add('Salsicha', 2);
  } else if (cat.includes('porc')) {
    if (name.includes('familia')) {
      add('Batata palito', 1000); add('Frango desfiado', 200); add('Cream cheese', 100);
      add('Bacon', 100); add('Calabresa', 100); add('Costelinha suína BBQ', 150);
      add('Maionese verde', 60); add('Ketchup', 40);
      return [...r.entries()].map(([ingredient, quantity]) => ({ ingredient, quantity }));
    }
    if (has('batata rustica')) add('Batata rústica', 500);
    else if (has('batata palito', 'batatas fritas', 'fritas')) add('Batata palito', 500);
    if (has('aipim')) add('Aipim', 500);
    if (has('aneis de cebola')) add('Anéis de cebola', 12);
    if (has('peito de frango empanado')) add('Peito de frango empanado', 300);
  } else if (cat.includes('pasteis') || cat.includes('acai')) {
    if (has('pastel', 'pasteis')) add('Massa de pastel', 1);
    if (name === 'acai') add('Açaí', 300);
    if (name === 'cupuacu') add('Cupuaçu', 300);
    if (name.includes('sorvete')) add('Sorvete', 300);
    if (name.includes('acai com cupuacu')) { add('Açaí', 150); add('Cupuaçu', 150); }
  }

  // Ingredientes citados na descrição (quantidades editáveis pelo dono).
  if (has('queijo fatiado') || /(^|[, ])queijo([, ]|$)/.test(desc)) add('Queijo fatiado', 1);
  if (has('molho cheddar')) add('Molho cheddar', 30);
  if (has('bacon')) add('Bacon', cat.includes('porc') ? 80 : 30);
  if (has('calabresa')) add('Calabresa', cat.includes('porc') ? 100 : 40);
  if (has('frango desfiado')) add('Frango desfiado', cat.includes('porc') ? 150 : 50);
  if (has('costelinha')) add('Costelinha suína BBQ', cat.includes('porc') ? 150 : 60);
  if (has('coracao')) add('Coração', cat.includes('porc') ? 150 : 60);
  if (has('ovo')) add('Ovo', 1);
  if (has('alface')) add('Alface', 20);
  if (has('tomate')) add('Tomate', 30);
  if (has('cebola roxa')) add('Cebola roxa', 20);
  if (has('cebola caramelizada')) add('Cebola caramelizada', 30);
  if (has('aneis de cebola') && !cat.includes('porc')) add('Anéis de cebola', 2);
  if (has('maionese verde', 'maionese caseira')) add('Maionese verde', 20);
  if (has('maionese chipotle')) add('Maionese chipotle', 20);
  if (has('cream cheese')) add('Cream cheese', cat.includes('porc') ? 80 : 30);
  if (has('ketchup')) add('Ketchup', 15);
  if (has('barbecue', 'bbq') && !has('costelinha')) add('Barbecue', 20);
  if (has('sweet chilli')) add('Sweet chilli', 15);
  if (has('picles')) add('Picles', 20);
  if (has('vinagrete')) add('Vinagrete', 40);
  if (has('batata palha')) add('Batata palha', 20);
  if (has('requeijao')) add('Requeijão', 30);
  return [...r.entries()].map(([ingredient, quantity]) => ({ ingredient, quantity }));
}

function monthKeySaoPaulo(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit',
  }).formatToParts(date);
  const y = parts.find((p) => p.type === 'year').value;
  const m = parts.find((p) => p.type === 'month').value;
  return `${y}-${m}`;
}

function coverageDays(currentStock, consumedLast30Days) {
  if (currentStock === null || currentStock === undefined) return null;
  const daily = Math.max(0, Number(consumedLast30Days) || 0) / 30;
  if (daily <= 0) return null;
  return Math.max(0, Number(currentStock) || 0) / daily;
}

function suggestedPurchaseQty({ currentStock, minStock, consumedLast30Days }) {
  if (currentStock === null || currentStock === undefined) return 0;
  const current = Number(currentStock) || 0;
  const min = Math.max(0, Number(minStock) || 0);
  const daily = Math.max(0, Number(consumedLast30Days) || 0) / 30;
  const target = Math.max(min, daily * 7);
  return Math.max(0, Math.ceil((target - current) * 1000) / 1000);
}

module.exports = { INGREDIENT_SEED, INGREDIENT_CATEGORIES, categoryForIngredient, normalizeIngredientCategory, recipeForProduct, monthKeySaoPaulo, coverageDays, suggestedPurchaseQty };
