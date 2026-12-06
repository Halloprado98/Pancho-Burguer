// Pancho — storefront
const BRL = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
let store = null, cart = {}, cat = 'Todos', coords = null, fee = null, customer = null;

// Ordem fixa das categorias no "Todos": hambúrgueres primeiro, drinks por último.
const CAT_ORDER = ['Hambúrgueres', 'Combos', 'Dogs', 'Porções', 'Pastéis & Açaí', 'Bebidas', 'Cervejas', 'Drinks'];

// Fotos ilustrativas por categoria (Unsplash, URLs públicas estáveis, verificadas).
// NÃO são as fotos reais da Pancho — as fotos reais chegam quando o dono enviar.
const CAT_IMG = {
  'Hambúrgueres': 'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?w=800&q=80&auto=format&fit=crop',
  'Combos': 'https://images.unsplash.com/photo-1571091718767-18b5b1457add?w=800&q=80&auto=format&fit=crop',
  'Dogs': 'https://images.unsplash.com/photo-1600555379765-f82335a7b1b0?w=800&q=80&auto=format&fit=crop',
  'Porções': 'https://images.unsplash.com/photo-1573080496219-bb080dd4f877?w=800&q=80&auto=format&fit=crop',
  'Bebidas': 'https://images.unsplash.com/photo-1554866585-cd94860890b7?w=800&q=80&auto=format&fit=crop',
  'Cervejas': 'https://images.unsplash.com/photo-1608270586620-248524c67de9?w=800&q=80&auto=format&fit=crop',
  'Drinks': 'https://images.unsplash.com/photo-1551538827-9c037cb4f32a?w=800&q=80&auto=format&fit=crop',
  'Pastéis & Açaí': 'https://images.unsplash.com/photo-1601050690597-df0568f70950?w=800&q=80&auto=format&fit=crop',
};
const ACAI_IMG = 'https://images.unsplash.com/photo-1590301157890-4810ed352733?w=800&q=80&auto=format&fit=crop';
function imgFor(p) {
  if (p.image_key && /^https?:\/\//i.test(p.image_key)) return p.image_key;
  if (p.category === 'Pastéis & Açaí' && /açaí|cupuaçu|sorvete/i.test(p.name)) return ACAI_IMG;
  return CAT_IMG[p.category] || CAT_IMG['Hambúrgueres'];
}

const $ = (id) => document.getElementById(id);
const theme = localStorage.getItem('pancho_theme') || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
document.documentElement.setAttribute('data-theme', theme);
$('themeBtn').onclick = () => {
  const t = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', t);
  localStorage.setItem('pancho_theme', t);
};

async function api(path, opts) {
  const r = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Erro ao falar com o servidor.');
  return j;
}

async function load() {
  store = await api('/api/storefront');
  $('shopInfo').textContent = `${store.address} — ${store.hours} — WhatsApp (47) 98849-3651`;
  $('footInfo').textContent = `${store.address} — ${store.hours}`;
  $('pixInfo').textContent = store.pix_key ? `(chave Pix: ${store.pix_key} — ${store.pix_name})` : '(a chave Pix é combinada no WhatsApp)';
  const present = CAT_ORDER.filter((c) => store.products.some((p) => p.category === c));
  const cats = ['Todos', ...present];
  $('cats').innerHTML = cats.map((c) => `<button type="button" data-cat="${c}" class="${c === cat ? 'active' : ''}">${c}</button>`).join('');
  document.querySelectorAll('#cats button').forEach((b) => (b.onclick = () => { cat = b.dataset.cat; render(); }));
  render();
  refreshMe();
}

function cardHtml(p) {
  return `
    <article class="card">
      <img class="card-img" src="${imgFor(p)}" alt="${p.name}" loading="lazy" onerror="this.style.display='none'">
      <div class="card-body">
        <h3>${p.name}</h3>
        <p class="desc">${p.description}</p>
        <div class="row"><span class="price">${p.price_from ? 'a partir de ' : ''}${BRL(p.price_cents)}</span>
        <button type="button" onclick="addToCart(${p.id})">Adicionar</button></div>
      </div>
    </article>`;
}

function render() {
  const q = ($('search').value || '').toLowerCase();
  const match = (p) => (p.name + ' ' + p.description).toLowerCase().includes(q);
  let html = '';
  if (cat === 'Todos') {
    for (const c of CAT_ORDER) {
      const list = store.products.filter((p) => p.category === c && match(p));
      if (!list.length) continue;
      html += `<h2 class="cat-title">${c}</h2><div class="grid">${list.map(cardHtml).join('')}</div>`;
    }
  } else {
    const list = store.products.filter((p) => p.category === cat && match(p));
    html = list.length ? `<div class="grid">${list.map(cardHtml).join('')}</div>` : '';
  }
  $('menu').innerHTML = html || '<p class="note">Nada encontrado nessa busca.</p>';
}

window.addToCart = (id) => { cart[id] = (cart[id] || 0) + 1; renderCart(); };
function renderCart() {
  const n = Object.values(cart).reduce((a, b) => a + b, 0);
  $('cartCount').textContent = n;
  let total = 0;
  $('cartItems').innerHTML = Object.entries(cart).map(([id, qty]) => {
    const p = store.products.find((x) => x.id === Number(id));
    total += p.price_cents * qty;
    return `<div class="line"><span>${qty}x ${p.name}</span><span>${BRL(p.price_cents * qty)} <button class="ghost small" type="button" onclick="rmCart(${id})">−</button></span></div>`;
  }).join('') || '<p class="note">Sacola vazia.</p>';
  $('cartTotal').textContent = BRL(total + (fee || 0));
  updateChange();
}
window.rmCart = (id) => { cart[id]--; if (cart[id] <= 0) delete cart[id]; renderCart(); };

$('search').oninput = render;
const openDrawer = () => $('drawer').classList.add('open');
const closeDrawer = () => $('drawer').classList.remove('open');
$('cartBtn').onclick = openDrawer; $('closeDrawer').onclick = closeDrawer;

document.querySelectorAll('input[name="dtype"]').forEach((r) => (r.onchange = () => {
  $('deliveryBox').style.display = r.value === 'delivery' ? '' : 'none';
  if (r.value === 'pickup') { fee = 0; $('feeInfo').textContent = 'Retirada no balcão — sem taxa.'; }
  renderCart();
}));
document.querySelectorAll('input[name="pay"]').forEach((r) => (r.onchange = () => {
  $('cashBox').classList.toggle('hidden', r.value !== 'cash');
  updateChange();
}));
$('fCash').oninput = updateChange;
function updateChange() {
  const total = Object.entries(cart).reduce((a, [id, q]) => a + store.products.find((x) => x.id === Number(id)).price_cents * q, 0) + (fee || 0);
  const cash = Number($('fCash').value || 0);
  $('changeInfo').textContent = cash ? (cash >= total ? `Troco: ${BRL(Math.round((cash - total) * 100))}` : `Faltam ${BRL(Math.round((total - cash) * 100))} — o valor é menor que o total.`) : '';
}

$('geoBtn').onclick = () => {
  navigator.geolocation?.getCurrentPosition(async (pos) => {
    coords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
    const est = await api('/api/estimate-delivery', { method: 'POST', body: JSON.stringify(coords) });
    applyFee(est);
  }, () => { $('feeInfo').textContent = 'Não consegui sua localização — digite o endereço.'; });
};
async function applyFee(est) {
  if (est.fee_cents === null) {
    fee = null;
    $('feeInfo').textContent = est.geocode_failed
      ? 'Não encontrei esse endereço no mapa — confira rua, número e cidade e tente de novo.'
      : 'Taxa de entrega a combinar no WhatsApp.';
  } else {
    fee = est.fee_cents;
    const zoneTxt = est.zone_label ? ` — faixa ${est.zone_label} km` : '';
    $('feeInfo').textContent = `Você está a ${est.distance_km} km${zoneTxt} — taxa ${BRL(fee)}.`;
  }
  renderCart();
}
async function estimateFromAddress() {
  const street = [$('fStreet').value, $('fNumber').value].filter(Boolean).join(' ');
  const addr = [street, $('fNeighbourhood').value, $('fCity').value || 'Guaramirim'].filter(Boolean).join(', ');
  if (addr.length < 8) return;
  const est = await api('/api/estimate-delivery', { method: 'POST', body: JSON.stringify({ address: addr }) });
  if (est.lat) coords = { lat: est.lat, lng: est.lng };
  applyFee(est);
}
['fStreet', 'fNumber', 'fNeighbourhood', 'fCity'].forEach((id) => $(id).addEventListener('change', estimateFromAddress));

async function refreshMe() {
  const { customer: c } = await api('/api/auth/me');
  customer = c;
  if (c) {
    $('accountBtn').textContent = `Olá, ${c.name.split(' ')[0]} (sair)`;
    $('fName').value = c.name; $('fPhone').value = c.phone;
    $('fStreet').value = c.street || ''; $('fNumber').value = c.number || ''; $('fNeighbourhood').value = c.neighbourhood || ''; $('fCity').value = c.city || 'Guaramirim';
    $('loginBox').classList.add('hidden');
    document.getElementById('loginForm')?.classList.add('hidden');
    if (c.lat) { coords = { lat: c.lat, lng: c.lng }; const est = await api('/api/estimate-delivery', { method: 'POST', body: JSON.stringify(coords) }); applyFee(est); }
    const { orders } = await api('/api/my-orders');
    $('myOrders').innerHTML = orders.map((o) => `<div class="line"><span>#${o.id} — ${o.status} — ${BRL(o.total_cents)}</span><span>${new Date(o.created_at).toLocaleDateString('pt-BR')}</span></div>`).join('') || '<p class="note">Nenhum pedido ainda.</p>';
  } else {
    $('accountBtn').textContent = 'Entrar';
    $('loginBox').classList.remove('hidden');
    document.getElementById('loginForm')?.classList.remove('hidden');
  }
}
$('accountBtn').onclick = async () => {
  if (customer) { await api('/api/auth/logout', { method: 'POST' }); customer = null; refreshMe(); return; }
  openDrawer();
  $('loginBox').classList.remove('hidden');
  document.getElementById('lPhone')?.focus();
  document.getElementById('loginForm')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
};
$('loginBtn').onclick = async () => {
  const phone = $('lPhone').value, pass = $('lPass').value;
  if (!phone || !pass) { $('loginMsg').textContent = 'Informe o celular e a senha.'; return; }
  try {
    await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ phone, password: pass }) });
    $('loginMsg').textContent = '';
    await refreshMe();
  } catch (e) { $('loginMsg').textContent = e.message; }
};

$('placeOrder').onclick = async () => {
  try {
    const pay = document.querySelector('input[name="pay"]:checked').value;
    const dtype = document.querySelector('input[name="dtype"]:checked').value;
    if (!Object.keys(cart).length) return alert('Sua sacola está vazia.');
    if (!customer && $('fPass').value) {
      try {
        await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ phone: $('fPhone').value, password: $('fPass').value }) });
      } catch (loginErr) {
        try {
          await api('/api/auth/register', { method: 'POST', body: JSON.stringify({
            name: $('fName').value, phone: $('fPhone').value, password: $('fPass').value,
            street: $('fStreet').value, number: $('fNumber').value, neighbourhood: $('fNeighbourhood').value, city: $('fCity').value,
            lat: coords?.lat, lng: coords?.lng,
          }) });
        } catch (regErr) {
          return alert('Não consegui entrar com essa senha. Se você já tem conta, entre com a senha certa no botão "Entrar" — ou use outra senha para criar a conta. (' + regErr.message + ')');
        }
      }
      await refreshMe();
    }
    const body = {
      items: Object.entries(cart).map(([id, qty]) => ({ id: Number(id), qty })),
      payment_method: pay, notes: $('fNotes').value,
      customer_name: $('fName').value, customer_phone: $('fPhone').value,
      address_text: [[$('fStreet').value, $('fNumber').value].filter(Boolean).join(' '), $('fNeighbourhood').value, $('fCity').value].filter(Boolean).join(', '),
      lat: coords?.lat, lng: coords?.lng, delivery_type: dtype,
      cash_amount_cents: pay === 'cash' ? Math.round(Number($('fCash').value || 0) * 100) : null,
    };
    const r = await api('/api/orders', { method: 'POST', body: JSON.stringify(body) });
    cart = {}; fee = null; renderCart();
    $('orderMsg').innerHTML = `Pedido #${r.order_id} registrado! Total ${BRL(r.total_cents)}${r.change_cents ? ` — troco de ${BRL(r.change_cents)}` : ''}.<br><a href="${r.whatsapp_link}" target="_blank" rel="noopener">Confirmar no WhatsApp da loja</a>${store.pix_key && pay === 'pix' ? `<br>Pix: ${store.pix_key} (${store.pix_name})` : ''}`;
    refreshMe();
  } catch (e) { alert(e.message); }
};

load().catch((e) => { $('menu').innerHTML = `<p>Não consegui carregar o cardápio: ${e.message}</p>`; });
