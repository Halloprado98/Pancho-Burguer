// Pancho — storefront
const BRL = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
let store = null, cart = {}, cat = 'Todos', coords = null, fee = null, customer = null, resetToken = null, deliveryEstimate = null, deliveryFarMinApplies = false;
let checkoutRequestId = null, pixPollTimer = null;
const newCheckoutRequestId = () => (crypto.randomUUID ? crypto.randomUUID() : `pancho-${Date.now()}-${Math.random().toString(16).slice(2)}`);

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
  // Foto do produto: URL (https://…) ou data URL (data:image/…) do upload do
  // aparelho, salva no banco. Qualquer outra coisa cai para a foto da categoria.
  if (p.image_key && /^(https?:\/\/|data:image\/(jpeg|png|webp);base64,)/i.test(p.image_key)) return p.image_key;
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
  $('pixInfo').textContent = store.pix_mp_enabled
    ? `(QR Code no site, confirmação automática — vale por ${store.pix_expires_minutes || 30} min)`
    : store.pix_key ? `(chave Pix: ${store.pix_key} — ${store.pix_name})` : '(a chave Pix é combinada no WhatsApp)';
  updatePixEmailBox();
  $('sideAddress').textContent = store.address;
  $('sideHours').textContent = store.hours;
  $('sideWhats').href = `https://wa.me/${store.whatsapp}`;
  $('sideCall').href = `tel:+${store.whatsapp}`;
  updateOpenStatus();
  if (!store.google_enabled) {
    $('googleBtn').classList.add('disabled');
    $('googleBtn').setAttribute('aria-disabled', 'true');
    $('googleNote').textContent = 'Entrar com Google ainda não está configurado nesta loja.';
  }
  const params = new URLSearchParams(location.search);
  if (params.get('reset_token')) { resetToken = params.get('reset_token'); openAccount(); showAuthTab('reset'); }
  if (params.get('auth') === 'google-not-configured') { openAccount(); $('googleNote').textContent = 'Entrar com Google ainda não está configurado nesta loja.'; }
  if (params.get('auth') === 'google-error') { openAccount(); $('aLoginMsg').textContent = 'Não consegui entrar com o Google. Tente de novo ou entre com e-mail e senha.'; }
  if (params.get('auth') === 'google-complete-profile') openAccount();
  const present = CAT_ORDER.filter((c) => store.products.some((p) => p.category === c));
  const cats = ['Todos', ...present];
  $('cats').innerHTML = cats.map((c) => `<button type="button" data-cat="${c}" class="${c === cat ? 'active' : ''}">${c}</button>`).join('');
  document.querySelectorAll('#cats button').forEach((b) => (b.onclick = () => { cat = b.dataset.cat; render(); }));
  render();
  refreshMe();
}

function cardHtml(p) {
  const soldOut = p.available === false;
  const lowStock = !soldOut && p.stock_quantity !== null && p.stock_quantity !== undefined && Number(p.stock_quantity) <= 5;
  return `
    <article class="card${soldOut ? ' sold-out' : ''}">
      <img class="card-img" src="${imgFor(p)}" alt="${p.name}" loading="lazy" onerror="this.style.display='none'">
      <div class="card-body">
        <h3>${p.name}</h3>
        <p class="desc">${p.description}</p>
        ${soldOut ? '<p class="note"><b>Esgotado hoje</b></p>' : lowStock ? `<p class="note">Restam ${p.stock_quantity}</p>` : ''}
        <div class="row"><span class="price">${p.price_from ? 'a partir de ' : ''}${BRL(p.price_cents)}</span>
        <button type="button" ${soldOut ? 'disabled' : ''} onclick="addToCart(${p.id})">${soldOut ? 'Indisponível' : 'Adicionar'}</button></div>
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

window.addToCart = (id) => {
  const p = store.products.find((x) => x.id === Number(id));
  if (!p || p.available === false) { alert('Esse item está esgotado hoje.'); return; }
  if (p.stock_quantity !== null && p.stock_quantity !== undefined && (cart[id] || 0) + 1 > Number(p.stock_quantity)) { alert(`Só restam ${p.stock_quantity} desse item.`); return; }
  cart[id] = (cart[id] || 0) + 1; renderCart();
};
window.chgQty = (id, d) => {
  const p = store.products.find((x) => x.id === Number(id));
  if (d > 0 && p && p.stock_quantity !== null && p.stock_quantity !== undefined && (cart[id] || 0) + d > Number(p.stock_quantity)) { alert(`Só restam ${p.stock_quantity} desse item.`); return; }
  cart[id] = (cart[id] || 0) + d; if (cart[id] <= 0) delete cart[id]; renderCart();
};
window.rmCart = (id) => { delete cart[id]; renderCart(); };
function cartSubtotal() {
  return Object.entries(cart).reduce((a, [id, q]) => { const p = store.products.find((x) => x.id === Number(id)); return a + (p ? p.price_cents * q : 0); }, 0);
}
function pointsDiscount(subtotal) {
  const cfg = store && store.points;
  if (!cfg || !cfg.enabled || !customer || !$('usePoints') || !$('usePoints').checked) return { discount: 0, points: 0 };
  const balance = customer.points_balance || 0;
  if (balance < Math.max(1, cfg.min_redeem) || cfg.discount_cents_per_point <= 0) return { discount: 0, points: 0 };
  const cap = Math.floor(subtotal * Math.min(100, Math.max(0, cfg.max_discount_percent ?? 10)) / 100);
  const discount = Math.min(subtotal, cap, balance * cfg.discount_cents_per_point);
  return { discount, points: Math.ceil(discount / cfg.discount_cents_per_point) };
}
function cartTotalCents() {
  const subtotal = cartSubtotal();
  return subtotal - pointsDiscount(subtotal).discount + (fee || 0);
}
function renderTurbine() {
  const box = $('turbineBox'); if (!box || !store) return;
  const cats = ['Bebidas', 'Cervejas', 'Drinks', 'Porções'];
  let list = store.products.filter((p) => p.turbine && p.available !== false && !cart[p.id]);
  if (!list.length) list = store.products.filter((p) => cats.includes(p.category) && p.available !== false && !cart[p.id]);
  list = list.slice(0, 8);
  box.classList.toggle('hidden', !list.length || !Object.keys(cart).length);
  $('turbineList').innerHTML = list.map((p) => `
    <article class="turbine-card">
      <img src="${imgFor(p)}" alt="" loading="lazy" onerror="this.style.display='none'">
      <b>${p.name}</b><span class="price">${BRL(p.price_cents)}</span>
      <button type="button" onclick="addToCart(${p.id})" aria-label="Adicionar ${p.name}">+</button>
    </article>`).join('');
}
function updateOpenStatus() {
  // Horário existente no sistema: Ter a Dom a partir das 18h (segunda fechado).
  const now = new Date(); const day = now.getDay(); const h = now.getHours() + now.getMinutes() / 60;
  const close = (day === 5 || day === 6) ? 24 : 23;
  const open = day !== 1 && h >= 18 && h < close;
  $('openStatus').textContent = open ? '● ESTAMOS ABERTOS' : '● ESTAMOS FECHADOS';
  $('openStatus').classList.toggle('open', open);
}
function renderCart() {
  const n = Object.values(cart).reduce((a, b) => a + b, 0);
  $('cartCount').textContent = n;
  const subtotal = cartSubtotal();
  $('cartItems').innerHTML = Object.entries(cart).map(([id, qty]) => {
    const p = store.products.find((x) => x.id === Number(id));
    if (!p) return '';
    return `<div class="cart-line">
      <img class="cart-thumb" src="${imgFor(p)}" alt="" loading="lazy" onerror="this.style.display='none'">
      <div class="cart-info"><b>${p.name}</b><span class="note">${BRL(p.price_cents)} cada</span></div>
      <div class="qty">
        <button type="button" class="ghost small" onclick="chgQty(${id},-1)" aria-label="Diminuir quantidade">−</button>
        <span>${qty}</span>
        <button type="button" class="ghost small" onclick="chgQty(${id},1)" aria-label="Aumentar quantidade">+</button>
      </div>
      <span class="cart-line-total">${BRL(p.price_cents * qty)}</span>
      <button type="button" class="ghost small cart-remove" onclick="rmCart(${id})" aria-label="Remover ${p.name}">✕</button>
    </div>`;
  }).join('') || '<p class="note">Sacola vazia — escolha um lanche no cardápio.</p>';
  const dtype = document.querySelector('input[name="dtype"]:checked')?.value;
  const pd = pointsDiscount(subtotal);
  $('cartSubtotal').textContent = BRL(subtotal);
  $('discountLine').classList.toggle('hidden', !pd.discount);
  $('cartDiscount').textContent = pd.discount ? `-${BRL(pd.discount)} (${pd.points} pontos)` : '—';
  $('cartFee').textContent = dtype === 'pickup' ? 'Retirada — sem taxa' : fee === null ? 'a combinar no WhatsApp' : BRL(fee);
  $('cartTotal').textContent = BRL(subtotal - pd.discount + (fee || 0));
  $('cartTotalFoot').textContent = BRL(subtotal - pd.discount + (fee || 0));
  const est = dtype === 'pickup' ? (store.estimated_pickup || deliveryEstimate) : deliveryEstimate;
  if ($('cartEstimate')) $('cartEstimate').textContent = est ? `aprox. ${est.label}` : 'calculando pelo endereço';
  const op = store.operation || {};
  const requiredMin = Math.max(Number(op.min_order_cents || 0), deliveryFarMinApplies ? Number(op.min_order_far_cents || 0) : 0);
  if ($('minOrderInfo')) $('minOrderInfo').textContent = requiredMin > 0 && subtotal > 0 && subtotal < requiredMin
    ? `Pedido mínimo de ${BRL(requiredMin)} para esse endereço. Faltam ${BRL(requiredMin - subtotal)} em itens.`
    : requiredMin > 0 ? `Pedido mínimo para esse endereço: ${BRL(requiredMin)}.` : '';
  renderTurbine();
  renderPointsBox();
  updateChange();
}

$('search').oninput = render;
const openDrawer = () => { $('accountDrawer').classList.remove('open'); $('drawer').classList.add('open'); };
const closeDrawer = () => $('drawer').classList.remove('open');
const openAccount = () => { $('drawer').classList.remove('open'); $('accountDrawer').classList.add('open'); };
const closeAccount = () => $('accountDrawer').classList.remove('open');
$('cartBtn').onclick = openDrawer; $('closeDrawer').onclick = closeDrawer; $('closeAccount').onclick = closeAccount;
function updatePixEmailBox() {
  const box = $('pixEmailBox'); if (!box || !store) return;
  const pay = document.querySelector('input[name="pay"]:checked')?.value;
  const show = !!store.pix_mp_enabled && pay === 'pix';
  box.classList.toggle('hidden', !show);
  if (show && !$('pixEmail').value) $('pixEmail').value = (customer && customer.email) || $('fEmail').value || '';
}
function stopPixPolling() { if (pixPollTimer) { clearInterval(pixPollTimer); pixPollTimer = null; } }
function showOrderConfirmation(r, pay) {
  stopPixPolling();
  const details = [`Total ${BRL(r.total_cents)}`];
  if (r.estimated) details.push(`tempo estimado aprox. ${r.estimated.label}`);
  if (r.change_cents) details.push(`troco de ${BRL(r.change_cents)}`);
  const pix = r.pix || null;
  const isAutoPix = pay === 'pix' && pix && pix.provider === 'mercadopago' && (pix.qr_code || pix.qr_code_base64);
  if (pay === 'pix' && !isAutoPix && store.pix_key) details.push(`Pix: ${store.pix_key} (${store.pix_name})`);
  $('orderConfirmationTitle').textContent = `Pedido #${r.order_id} registrado!`;
  $('orderConfirmationText').textContent = isAutoPix
    ? `Código do pedido: #${r.order_id}. ${details.join(' — ')}. Pague o Pix abaixo; assim que cair, o pedido é liberado automaticamente, sem confirmar no WhatsApp.`
    : `Código do pedido: #${r.order_id}. ${details.join(' — ')}.${r.pix_warning ? ' ' + r.pix_warning : ''} Confirme pelo WhatsApp para a loja preparar seu pedido.`;
  $('orderWhatsApp').href = r.whatsapp_link || `https://wa.me/${store.whatsapp}?text=${encodeURIComponent(`Olá! Fiz o pedido #${r.order_id} na Pancho Artesanal Burguer. Total: ${BRL(r.total_cents)}.`)}`;
  $('orderWhatsApp').classList.toggle('hidden', !!isAutoPix);
  const box = $('pixPaymentBox');
  box.classList.toggle('hidden', !isAutoPix);
  if (isAutoPix) {
    const img = $('pixQrImg');
    if (pix.qr_code_base64) { img.src = `data:image/png;base64,${pix.qr_code_base64}`; img.classList.remove('hidden'); }
    else img.classList.add('hidden');
    $('pixCopyCode').value = pix.qr_code || '';
    const ticket = $('pixTicketLink');
    if (pix.ticket_url) { ticket.href = pix.ticket_url; ticket.classList.remove('hidden'); } else ticket.classList.add('hidden');
    $('pixStatusText').textContent = pix.confirmed
      ? 'Pix confirmado ✓ Pedido liberado para preparo.'
      : `Aguardando pagamento… o código vale até ${pix.expires_at ? new Date(pix.expires_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : 'o prazo informado'}.`;
    if (!pix.confirmed) {
      pixPollTimer = setInterval(async () => {
        try {
          const st = await api(`/api/orders/${r.order_id}/pix-status`);
          if (st.pix_confirmed) {
            stopPixPolling();
            $('pixStatusText').textContent = 'Pix confirmado ✓ Pedido liberado para preparo.';
            $('orderConfirmationText').textContent = `Código do pedido: #${r.order_id}. Pix confirmado e pedido liberado automaticamente.`;
          } else if (st.status === 'cancelled' || st.pix_status === 'expired') {
            stopPixPolling();
            $('pixStatusText').textContent = 'O Pix expirou e o pedido foi cancelado. Faça um novo pedido se ainda quiser.';
          }
        } catch (e) { /* tenta de novo no próximo ciclo */ }
      }, 4000);
    }
  }
  $('orderConfirmation').classList.remove('hidden');
}
$('pixCopyBtn').onclick = async () => {
  const code = $('pixCopyCode').value;
  try { await navigator.clipboard.writeText(code); $('pixStatusText').textContent = 'Código Pix copiado. Aguardando pagamento…'; }
  catch (e) { $('pixCopyCode').select(); document.execCommand('copy'); }
};
$('closeOrderConfirmation').onclick = () => { stopPixPolling(); $('orderConfirmation').classList.add('hidden'); };
$('guestLoginLink').onclick = openAccount;
$('guestSwitch').onclick = openAccount;
const openSide = () => { $('sideDrawer').classList.add('open'); $('sideOverlay').classList.remove('hidden'); $('sideDrawer').setAttribute('aria-hidden', 'false'); $('sideMenuBtn').setAttribute('aria-expanded', 'true'); updateOpenStatus(); };
const closeSide = () => { $('sideDrawer').classList.remove('open'); $('sideOverlay').classList.add('hidden'); $('sideDrawer').setAttribute('aria-hidden', 'true'); $('sideMenuBtn').setAttribute('aria-expanded', 'false'); };
$('sideMenuBtn').onclick = openSide; $('closeSide').onclick = closeSide; $('sideOverlay').onclick = closeSide;
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { closeSide(); closeDrawer(); closeAccount(); } });
document.querySelectorAll('[data-side]').forEach((b) => (b.onclick = () => {
  const k = b.dataset.side; closeSide();
  if (k === 'home') window.scrollTo({ top: 0, behavior: 'smooth' });
  if (k === 'menu') $('menu').scrollIntoView({ behavior: 'smooth' });
  if (k === 'cart') openDrawer();
  if (k === 'location') { openDrawer(); $('feeInfo').textContent = store ? `Loja: ${store.address}. Informe seu endereço para calcular a taxa de entrega.` : ''; }
  if (k === 'orders' || k === 'account' || k === 'points') openAccount();
}));
if ($('usePoints')) $('usePoints').onchange = renderCart;
function renderPointsBox() {
  const box = $('pointsBox'); if (!box || !store) return;
  const cfg = store.points;
  if (!cfg || !cfg.enabled) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  if (!customer) { $('pointsInfo').textContent = 'Entre na sua conta para ganhar e usar pontos.'; $('usePoints').disabled = true; return; }
  const bal = customer.points_balance || 0;
  $('usePoints').disabled = bal < Math.max(1, cfg.min_redeem);
  $('pointsInfo').textContent = `Você tem ${bal} pontos. Mínimo para usar: ${cfg.min_redeem} pontos (${BRL(cfg.min_redeem * cfg.discount_cents_per_point)} de desconto).`;
}

document.querySelectorAll('input[name="dtype"]').forEach((r) => (r.onchange = () => {
  $('deliveryBox').style.display = r.value === 'delivery' ? '' : 'none';
  if (r.value === 'pickup') { fee = 0; deliveryEstimate = store ? store.estimated_pickup : null; deliveryFarMinApplies = false; $('feeInfo').textContent = 'Retirada no balcão — sem taxa.'; }
  renderCart();
}));
document.querySelectorAll('input[name="pay"]').forEach((r) => (r.onchange = () => {
  $('cashBox').classList.toggle('hidden', r.value !== 'cash');
  updatePixEmailBox();
  updateChange();
}));
$('fCash').oninput = updateChange;
function updateChange() {
  if (!store) return;
  const total = cartTotalCents() / 100;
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
  deliveryEstimate = est.estimated || deliveryEstimate;
  deliveryFarMinApplies = !!est.min_order_far_applies;
  if (est.fee_cents === null) {
    fee = null;
    // Cliente vê só a mensagem simples: sem faixa e sem distância.
    $('feeInfo').textContent = est.out_of_area
      ? (est.message || 'Não entregamos nesse endereço. Você pode retirar o pedido no balcão da Pancho.')
      : est.geocode_failed
        ? 'Não encontrei esse endereço no mapa — confira rua, número e cidade e tente de novo.'
        : (est.message || 'Taxa de entrega a combinar no WhatsApp.');
  } else {
    fee = est.fee_cents;
    $('feeInfo').textContent = `Taxa de entrega: ${BRL(fee)}.`;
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
    $('accountBtn').textContent = `Olá, ${c.name.split(' ')[0]}`;
    $('fName').value = c.name; $('fPhone').value = c.phone; $('fEmail').value = c.email || ''; if ($('pixEmail') && !$('pixEmail').value) $('pixEmail').value = c.email || ''; updatePixEmailBox();
    $('fStreet').value = c.street || ''; $('fNumber').value = c.number || ''; $('fNeighbourhood').value = c.neighbourhood || ''; $('fCity').value = c.city || 'Guaramirim';
    $('guestLogged').classList.remove('hidden');
    $('guestForm').classList.add('hidden');
    $('guestName').textContent = c.name; $('guestPhone').textContent = c.phone;
    $('authOut').classList.add('hidden');
    $('authIn').classList.remove('hidden');
    $('changePassBox').classList.toggle('hidden', !c.must_change_password);
    if (c.must_change_password) {
      $('accountBtn').textContent = 'Trocar senha';
      $('changePassMsg').textContent = 'Você entrou com a senha temporária. Crie uma nova senha para continuar.';
      openAccount();
    }
    $('completeProfileBox').classList.toggle('hidden', !!c.profile_complete);
    if (!c.profile_complete) {
      $('cpName').value = c.name || ''; $('cpPhone').value = c.phone || '';
      $('cpStreet').value = c.street || ''; $('cpNumber').value = c.number || '';
      $('cpNeighbourhood').value = c.neighbourhood || ''; $('cpCity').value = c.city || 'Guaramirim';
      openAccount();
    }
    $('authHello').textContent = `Olá, ${c.name}!`;
    $('authData').textContent = `${[c.email, c.phone].filter(Boolean).join(' · ')} — ${[c.street, c.number, c.neighbourhood, c.city].filter(Boolean).join(', ') || 'sem endereço salvo'}`;
    $('epName').value = c.name || ''; $('epEmail').value = c.email || ''; $('epPhone').value = c.phone || '';
    $('epStreet').value = c.street || ''; $('epNumber').value = c.number || '';
    $('epNeighbourhood').value = c.neighbourhood || ''; $('epCity').value = c.city || 'Guaramirim';
    $('epEmail').readOnly = !!c.google_linked;
    $('epEmailNote').textContent = c.google_linked
      ? 'Você entra com o Google, então o e-mail não pode ser trocado por aqui.'
      : '';
    if (c.lat) { coords = { lat: c.lat, lng: c.lng }; const est = await api('/api/estimate-delivery', { method: 'POST', body: JSON.stringify(coords) }); applyFee(est); }
    else if (c.street && c.number) { coords = null; await estimateFromAddress(); }
    try {
      const mp = await api('/api/my-points');
      customer.points_balance = mp.balance;
      $('myPoints').innerHTML = mp.points.enabled
        ? `<p><b>${mp.balance} pontos</b> — ${mp.points.per_real} ponto(s) por real gasto, cada ponto vale ${BRL(mp.points.discount_cents_per_point)} de desconto, mínimo de ${mp.points.min_redeem} para usar.</p>` +
          (mp.history.map((h) => `<div class="line"><span>${h.note || h.type}</span><span>${h.points > 0 ? '+' : ''}${h.points}</span></div>`).join('') || '<p class="note">Nenhum ponto ainda — peça e ganhe pontos quando o pedido for entregue.</p>')
        : '<p class="note">O programa de pontos ainda não foi ativado pela loja.</p>';
    } catch (e) { $('myPoints').innerHTML = '<p class="note">Não consegui carregar seus pontos.</p>'; }
    const { orders } = await api('/api/my-orders');
    $('myOrders').innerHTML = orders.map((o) => `<div class="line"><span>#${o.id} — ${o.status} — ${BRL(o.total_cents)}</span><span>${new Date(o.created_at).toLocaleDateString('pt-BR')}</span></div>`).join('') || '<p class="note">Nenhum pedido ainda.</p>';
  } else {
    $('accountBtn').textContent = 'Entrar';
    $('guestLogged').classList.add('hidden');
    $('guestForm').classList.remove('hidden');
    $('authOut').classList.remove('hidden');
    $('authIn').classList.add('hidden');
    $('changePassBox').classList.add('hidden');
    $('myOrders').innerHTML = '<p class="note">Faça login para ver seus pedidos.</p>';
  }
  renderCart();
}
// "Entrar" abre a gaveta da conta — nunca desloga direto: o botão Sair fica
// dentro de "Minha conta", para ninguém sair sem querer.
$('accountBtn').onclick = openAccount;
function showAuthTab(which) {
  $('tabLogin').classList.toggle('active', which === 'login');
  $('tabRegister').classList.toggle('active', which === 'register');
  $('paneLogin').classList.toggle('hidden', which !== 'login');
  $('paneRegister').classList.toggle('hidden', which !== 'register');
  $('paneForgot').classList.toggle('hidden', which !== 'forgot');
  $('paneReset').classList.toggle('hidden', which !== 'reset');
  if (which === 'forgot' || which === 'reset') { $('paneLogin').classList.add('hidden'); $('paneRegister').classList.add('hidden'); }
}
$('tabLogin').onclick = () => showAuthTab('login');
$('tabRegister').onclick = () => showAuthTab('register');
$('aLoginBtn').onclick = async () => {
  const identifier = $('aPhone').value.trim(), pass = $('aPass').value;
  if (!identifier || !pass) { $('aLoginMsg').textContent = 'Informe o e-mail ou celular cadastrado e a senha.'; return; }
  try {
    const r = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ identifier, password: pass }) });
    $('aLoginMsg').textContent = '';
    await refreshMe();
    if (r.must_change_password) {
      // Entrou com a temporária: fica na gaveta para criar a nova senha.
      openAccount();
      $('changePassMsg').textContent = r.message || 'Crie uma nova senha para continuar.';
      return;
    }
    closeAccount();
  } catch (e) { $('aLoginMsg').textContent = e.message; }
};
$('forgotLink').onclick = () => {
  $('forgotEmail').value = $('aPhone').value.includes('@') ? $('aPhone').value : '';
  $('forgotMsg').textContent = store && !store.email_recovery_enabled
    ? 'A recuperação automática por e-mail ainda não está configurada nesta loja.' : '';
  showAuthTab('forgot');
};
$('forgotBack').onclick = () => showAuthTab('login');
$('forgotBtn').onclick = async () => {
  const email = $('forgotEmail').value.trim();
  if (!email) { $('forgotMsg').textContent = 'Informe o e-mail cadastrado.'; return; }
  try {
    const r = await api('/api/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) });
    $('forgotMsg').textContent = r.message;
  } catch (e) {
    $('forgotMsg').textContent = 'Se esse e-mail estiver cadastrado, você vai receber um link para criar uma nova senha.';
  }
};
$('resetBtn').onclick = async () => {
  try {
    const r = await api('/api/auth/reset-password', { method: 'POST', body: JSON.stringify({
      token: resetToken, new_password: $('resetPass').value, confirm_password: $('resetPass2').value }) });
    $('resetMsg').textContent = r.message;
    history.replaceState({}, '', '/');
    showAuthTab('login');
  } catch (e) { $('resetMsg').textContent = e.message; }
};
$('cpSave').onclick = async () => {
  try {
    await api('/api/auth/update', { method: 'POST', body: JSON.stringify({
      name: $('cpName').value, phone: $('cpPhone').value, street: $('cpStreet').value,
      number: $('cpNumber').value, neighbourhood: $('cpNeighbourhood').value, city: $('cpCity').value,
      lat: coords?.lat, lng: coords?.lng }) });
    $('cpMsg').textContent = 'Dados salvos.';
    await refreshMe();
  } catch (e) { $('cpMsg').textContent = e.message; }
};
$('editProfileBtn').onclick = () => {
  $('editProfileBox').classList.toggle('hidden');
  $('epMsg').textContent = '';
};
$('epCancel').onclick = () => { $('editProfileBox').classList.add('hidden'); refreshMe(); };
$('epSave').onclick = async () => {
  const payload = {
    name: $('epName').value.trim(), email: $('epEmail').value.trim(), phone: $('epPhone').value.trim(),
    street: $('epStreet').value.trim(), number: $('epNumber').value.trim(),
    neighbourhood: $('epNeighbourhood').value.trim(), city: $('epCity').value.trim(),
  };
  if (!payload.name || !payload.phone || !payload.street || !payload.number || !payload.neighbourhood || !payload.city) {
    $('epMsg').textContent = 'Preencha nome, WhatsApp, rua, número, bairro e cidade.'; return;
  }
  try {
    const r = await api('/api/auth/update', { method: 'POST', body: JSON.stringify(payload) });
    coords = null; // endereço pode ter mudado: recalcula a taxa pelo novo
    await refreshMe();
    $('editProfileBox').classList.remove('hidden');
    $('epMsg').textContent = r.message || 'Perfil atualizado.';
  } catch (e) { $('epMsg').textContent = e.message; }
};
$('changePassBtn').onclick = async () => {
  const nova = $('newPass').value, conf = $('newPass2').value;
  if (!nova || nova.length < 8) { $('changePassMsg').textContent = 'Crie uma senha de ao menos 8 caracteres.'; return; }
  if (nova !== conf) { $('changePassMsg').textContent = 'As senhas não conferem — digite a mesma senha nos dois campos.'; return; }
  try {
    const r = await api('/api/auth/change-password', { method: 'POST', body: JSON.stringify({ new_password: nova, confirm_password: conf }) });
    $('newPass').value = ''; $('newPass2').value = '';
    await refreshMe();
    $('changePassMsg').textContent = r.message || 'Senha trocada.';
    closeAccount();
  } catch (e) { $('changePassMsg').textContent = e.message; }
};
$('aRegisterBtn').onclick = async () => {
  try {
    await api('/api/auth/register', { method: 'POST', body: JSON.stringify({
      name: $('rName').value, email: $('rEmail').value, phone: $('rPhone').value, password: $('rPass').value,
      street: $('rStreet').value, number: $('rNumber').value, neighbourhood: $('rNeighbourhood').value, city: $('rCity').value,
      lat: coords?.lat, lng: coords?.lng,
    }) });
    $('aRegisterMsg').textContent = '';
    await refreshMe();
    closeAccount();
  } catch (e) { $('aRegisterMsg').textContent = e.message; }
};
$('aLogoutBtn').onclick = async () => { await api('/api/auth/logout', { method: 'POST' }); customer = null; await refreshMe(); };

$('placeOrder').onclick = async () => {
  const placeBtn = $('placeOrder');
  if (placeBtn.disabled) return;
  placeBtn.disabled = true;
  const placeBtnText = placeBtn.textContent;
  placeBtn.textContent = 'Enviando pedido…';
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
            name: $('fName').value, email: $('fEmail').value, phone: $('fPhone').value, password: $('fPass').value,
            street: $('fStreet').value, number: $('fNumber').value, neighbourhood: $('fNeighbourhood').value, city: $('fCity').value,
            lat: coords?.lat, lng: coords?.lng,
          }) });
        } catch (regErr) {
          return alert('Não consegui entrar com essa senha. Se você já tem conta, entre com a senha certa no botão "Entrar" — ou use outra senha para criar a conta. (' + regErr.message + ')');
        }
      }
      await refreshMe();
    }
    if (customer && !customer.profile_complete && dtype === 'delivery' && !$('fPhone').value) {
      openAccount();
      return alert('Complete seu WhatsApp e endereço em Minha conta para finalizar o pedido.');
    }
    if (customer && customer.must_change_password) {
      openAccount();
      return alert('Você entrou com a senha temporária. Crie uma nova senha em Minha conta para continuar e fazer o pedido.');
    }
    const body = {
      items: Object.entries(cart).map(([id, qty]) => ({ id: Number(id), qty })),
      payment_method: pay, notes: $('fNotes').value,
      customer_name: $('fName').value, customer_phone: $('fPhone').value,
      address_text: [[$('fStreet').value, $('fNumber').value].filter(Boolean).join(' '), $('fNeighbourhood').value, $('fCity').value].filter(Boolean).join(', '),
      lat: coords?.lat, lng: coords?.lng, delivery_type: dtype,
      cash_amount_cents: pay === 'cash' ? Math.round(Number($('fCash').value || 0) * 100) : null,
      use_points: !!($('usePoints') && $('usePoints').checked),
      customer_email: ($('pixEmail') && $('pixEmail').value) || $('fEmail').value || (customer && customer.email) || '',
      client_request_id: checkoutRequestId || (checkoutRequestId = newCheckoutRequestId()),
    };
    const r = await api('/api/orders', { method: 'POST', body: JSON.stringify(body) });
    checkoutRequestId = null;
    cart = {}; fee = null; renderCart();
    $('orderMsg').textContent = '';
    $('feeInfo').textContent = '';
    closeDrawer();
    showOrderConfirmation(r, pay);
    window.scrollTo({ top: 0, behavior: 'smooth' });
    refreshMe();
  } catch (e) { alert(e.message); }
  finally { placeBtn.disabled = false; placeBtn.textContent = placeBtnText; }
};

load().catch((e) => { $('menu').innerHTML = `<p>Não consegui carregar o cardápio: ${e.message}</p>`; });
