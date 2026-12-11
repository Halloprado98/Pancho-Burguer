// Pancho — painel do dono
const BRL = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const $ = (id) => document.getElementById(id);
let data = null, stage = 'open', counterCart = {}, counterCustomer = null, counterCat = 'Todos', zonesDirty = false, productDirty = false, selMonth = '', customerDirty = false, selectedCustomerId = null, customerQuery = '';
let counterRequestId = null;

const theme = localStorage.getItem('pancho_theme') || 'light';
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

$('loginBtn').onclick = async () => {
  try {
    await api('/api/admin/login', { method: 'POST', body: JSON.stringify({ password: $('adminPass').value }) });
    $('loginBox').classList.add('hidden'); $('panel').classList.remove('hidden'); $('logoutBtn').classList.remove('hidden');
    await load(); setInterval(() => { if (!$('panel').classList.contains('hidden')) load(true); }, 15000);
  } catch (e) { $('loginMsg').textContent = e.message; }
};
$('logoutBtn').onclick = async () => { await api('/api/admin/logout', { method: 'POST' }); location.reload(); };

document.querySelectorAll('[data-tab]').forEach((b) => (b.onclick = () => {
  document.querySelectorAll('[data-tab]').forEach((x) => x.classList.remove('active'));
  b.classList.add('active');
  ['orders', 'finance', 'customers', 'menu', 'inventory', 'zones', 'settings', 'counter'].forEach((t) => $('tab-' + t).classList.toggle('hidden', t !== b.dataset.tab));
}));

async function load(quiet) {
  data = await api('/api/admin/data' + (selMonth ? '?month=' + encodeURIComponent(selMonth) : ''));
  renderOrders(); renderFinance(); renderCustomers();
  // Não redesenha o cardápio enquanto o dono está editando um produto.
  if (!productDirty) renderMenu();
  // Não redesenha as faixas enquanto o dono está editando: o refresh
  // automático de 15 s apagava a taxa digitada antes de salvar.
  if (!zonesDirty) renderZones();
  renderSettings(); renderCounterCats();
  loadInventory().catch(() => {});
}

const STAGES = [['open', 'Em aberto'], ['new', 'Novos'], ['preparing', 'Em montagem'], ['out', 'Saiu para entrega'], ['delivered', 'Finalizados'], ['cancelled', 'Cancelados']];
function renderOrders() {
  const counts = { open: data.orders.filter((o) => ['new', 'preparing', 'out'].includes(o.status)).length };
  ['new', 'preparing', 'out', 'delivered', 'cancelled'].forEach((s) => (counts[s] = data.orders.filter((o) => o.status === s).length));
  $('stageFilters').innerHTML = STAGES.map(([k, l]) => `<button type="button" data-s="${k}" class="${stage === k ? 'active' : ''}">${l} (${counts[k] || 0})</button>`).join('');
  document.querySelectorAll('#stageFilters button').forEach((b) => (b.onclick = () => { stage = b.dataset.s; renderOrders(); }));
  const list = data.orders.filter((o) => stage === 'open' ? ['new', 'preparing', 'out'].includes(o.status) : o.status === stage);
  $('orders').innerHTML = list.map((o) => `
    <article class="card" style="margin-bottom:12px">
      <div class="row"><b>Pedido #${o.id}</b><span class="pill ${o.status}">${o.status === 'new' ? 'Novo' : o.status === 'preparing' ? 'Em montagem' : o.status === 'out' ? 'Saiu para entrega' : o.status === 'delivered' ? 'Entregue' : 'Cancelado'}</span></div>
      <p>${o.customer_name} — ${o.customer_phone}<br>${o.address_text || 'Retirada no balcão'}${o.notes ? `<br>Obs: ${o.notes}` : ''}</p>
      ${o.items.map((i) => `<div class="line"><span>${i.qty}x ${i.name}</span><span>${BRL(i.price_cents * i.qty)}</span></div>`).join('')}
      <div class="line"><span>Subtotal</span><span>${BRL(o.subtotal_cents)}</span></div>
      ${o.points_discount_cents ? `<div class="line"><span>Desconto de pontos (${o.points_redeemed} pontos)</span><span>-${BRL(o.points_discount_cents)}</span></div>` : ''}
      <div class="line"><span>Taxa</span><span>${o.delivery_fee_cents === null ? 'a combinar no WhatsApp' : BRL(o.delivery_fee_cents)}${o.delivery_route_km ? ` <span class="note">(rota ${Number(o.delivery_route_km).toFixed(1).replace('.', ',')} km${o.delivery_route_provider ? ' · ' + o.delivery_route_provider : ''})</span>` : ''}</span></div>
      <div class="total"><span>Total</span><span>${BRL(o.total_cents)}</span></div>
      <p>Pagamento: ${o.payment_method === 'pix' ? (o.pix_confirmed ? '<b>PAGO COM PIX ✓</b>' : o.pix_provider === 'mercadopago' ? `Pix automático — aguardando pagamento${o.pix_expires_at ? ` até ${new Date(o.pix_expires_at).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}` : ''}` : 'Pix manual — aguardando confirmação') : o.payment_method === 'cash' ? `Dinheiro — troco de ${BRL(o.change_cents || 0)}` : 'Cartão na maquininha'}</p>
      <p class="note">Criado: ${new Date(o.created_at).toLocaleString('pt-BR')}${o.printed_at ? ` — Comanda impressa às ${new Date(o.printed_at).toLocaleTimeString('pt-BR')}` : ''}</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        ${o.payment_method === 'pix' && !o.pix_confirmed && o.pix_provider !== 'mercadopago' ? `<button type="button" onclick="confirmPix(${o.id})">Confirmar Pix manual recebido</button>` : ''}
        ${o.status === 'new' ? `<button type="button" onclick="setStatus(${o.id},'preparing')">Aceitar e preparar</button>` : ''}
        ${o.status === 'preparing' ? `<button type="button" onclick="setStatus(${o.id},'out')">Saiu para entrega</button>` : ''}
        ${o.status === 'out' ? `<button type="button" onclick="setStatus(${o.id},'delivered')">Entregue</button>` : ''}
        ${['new', 'preparing', 'out'].includes(o.status) ? `<button type="button" class="ghost" onclick="setStatus(${o.id},'cancelled')">Cancelar</button>` : ''}
        <a class="btn ghost" href="/receipt/${o.id}" target="_blank" rel="noopener" onclick="markPrinted(${o.id})">Imprimir comanda</a>
        <a class="btn ghost" href="${o.whatsapp_link}" target="_blank" rel="noopener">Avisar o cliente no WhatsApp</a>
      </div>
    </article>`).join('') || '<p class="note">Nenhum pedido nessa etapa.</p>';
}
window.setStatus = async (id, s) => { try { await api(`/api/admin/orders/${id}/status`, { method: 'POST', body: JSON.stringify({ status: s }) }); load(); } catch (e) { alert(e.message); } };
window.confirmPix = async (id) => { try { await api(`/api/admin/orders/${id}/confirm-pix`, { method: 'POST' }); load(); } catch (e) { alert(e.message); } };
window.markPrinted = async (id) => { try { await api(`/api/admin/orders/${id}/mark-printed`, { method: 'POST' }); } catch (e) {} };

$('finMonth').onchange = () => { selMonth = $('finMonth').value; load(); };
function renderFinance() {
  const f = data.finance;
  // O seletor de mês mostra os meses que têm pedidos; a virada do mês só
  // muda o mês exibido — o histórico fica todo salvo no banco.
  if (!$('finMonth').value) $('finMonth').value = f.month_key;
  selMonth = $('finMonth').value;
  $('finMonth').min = f.months.length ? f.months[f.months.length - 1] : f.month_key;
  $('finance').innerHTML = `
    <div class="stat">Faturamento hoje<b>${BRL(f.today_cents)}</b></div>
    <div class="stat">Faturamento em ${f.month_label}<b>${BRL(f.month_cents)}</b></div>
    <div class="stat">Ticket médio (${f.month_label})<b>${BRL(f.avg_ticket_cents)}</b></div>
    <div class="stat">Pedidos em ${f.month_label}<b>${f.month_orders}</b></div>
    <div class="stat">Pedidos no total (não cancelados)<b>${f.total_orders}</b></div>`;
  $('best').innerHTML = f.best_sellers.map((b) => `<div class="line"><span>${b.name}</span><span>${b.qty} vendidos</span></div>`).join('') || '<p class="note">Sem vendas ainda.</p>';
  $('byPay').innerHTML = Object.entries(f.by_payment).map(([k, v]) => `<div class="line"><span>${k === 'pix' ? 'Pix' : k === 'cash' ? 'Dinheiro' : 'Cartão na maquininha'}</span><span>${BRL(v)}</span></div>`).join('') || '<p class="note">Sem vendas ainda.</p>';
  const monthQ = '?month=' + encodeURIComponent(f.month_key);
  if ($('exportOrders')) $('exportOrders').href = '/api/admin/export/orders.csv' + monthQ;
  if ($('exportFinance')) $('exportFinance').href = '/api/admin/export/finance.csv' + monthQ;
  const ex = data.exceptions || { counts: [], recent: [], repeat_customers: [] };
  if ($('exceptions')) $('exceptions').innerHTML =
    (ex.counts.length ? ex.counts.map((c) => `<div class="line"><span>${c.label}</span><span>${c.count}</span></div>`).join('') : '<p class="note">Nenhuma exceção registrada ainda.</p>')
    + (ex.repeat_customers.length ? '<h4>Clientes reincidentes em exceções</h4>' + ex.repeat_customers.map((c) => `<div class="line"><span>${c.phone}</span><span>${c.count} ocorrências</span></div>`).join('') : '')
    + (ex.recent.length ? '<h4>Últimas ocorrências</h4>' + ex.recent.slice(0, 15).map((e) => `<div class="line"><span>${e.label}${e.order_id ? ' — pedido #' + e.order_id : ''}<br><span class="note">${e.details || ''}</span></span><span>${new Date(e.created_at).toLocaleString('pt-BR')}</span></div>`).join('') : '');
}

function setPhotoPreview(src) {
  const img = $('pImgPreview');
  if (src) { img.src = src; img.classList.remove('hidden'); } else { img.removeAttribute('src'); img.classList.add('hidden'); }
}
// Upload da foto do aparelho: reduz no navegador (máx. 800 px, JPEG 0.82)
// e guarda como data URL no campo da foto — é isso que vai para o banco,
// que persiste no plano gratuito (o disco do Render Free não persiste).
$('pImgFile').addEventListener('change', () => {
  const file = $('pImgFile').files && $('pImgFile').files[0];
  if (!file) return;
  if (!/image\/(jpeg|png|webp)/i.test(file.type)) { $('pMsg').textContent = 'Escolha uma foto JPG, PNG ou WebP.'; $('pImgFile').value = ''; return; }
  if (file.size > 8 * 1024 * 1024) { $('pMsg').textContent = 'Foto muito grande — escolha uma foto de até 8 MB.'; $('pImgFile').value = ''; return; }
  const reader = new FileReader();
  reader.onload = () => {
    const im = new Image();
    im.onload = () => {
      const scale = Math.min(1, 800 / Math.max(im.width, im.height));
      const w = Math.max(1, Math.round(im.width * scale)), h = Math.max(1, Math.round(im.height * scale));
      const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
      const ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);
      ctx.drawImage(im, 0, 0, w, h);
      const dataUrl = cv.toDataURL('image/jpeg', 0.82);
      $('pImg').value = dataUrl;
      setPhotoPreview(dataUrl);
      productDirty = true;
      $('pMsg').textContent = 'Foto carregada do aparelho e pronta para salvar — clique em "Salvar produto".';
    };
    im.onerror = () => { $('pMsg').textContent = 'Não consegui ler essa foto — tente outra imagem.'; };
    im.src = reader.result;
  };
  reader.onerror = () => { $('pMsg').textContent = 'Não consegui ler essa foto — tente outra imagem.'; };
  reader.readAsDataURL(file);
});
// Se o dono digitar uma URL, mostra a pré-visualização dela também.
$('pImg').addEventListener('input', () => { const v = $('pImg').value.trim(); setPhotoPreview(/^https?:\/\//i.test(v) || /^data:image\//i.test(v) ? v : ''); });

function resetProductForm() {
  $('pId').value = ''; $('pName').value = ''; $('pDesc').value = ''; $('pCat').value = '';
  $('pPrice').value = ''; $('pImg').value = ''; $('pImgFile').value = ''; setPhotoPreview('');
  $('pFrom').checked = false; $('pActive').checked = true; $('pTurbine').checked = false; $('pStock').value = ''; $('pSoldOutToday').checked = false;
  $('pFormTitle').textContent = 'Adicionar produto';
  productDirty = false;
}
function renderMenu() {
  $('catsList').innerHTML = [...new Set(data.products.map((p) => p.category))].map((c) => `<option value="${c}">`).join('');
  $('menuList').innerHTML = data.products.map((p) => `
    <div class="line"><span><b>${p.name}</b> — ${p.category}<br><span class="note">${p.description}</span></span>
    <span>${p.turbine ? '<span class="badge">Turbine</span> ' : ''}${!p.active ? '<span class="badge">Inativo</span> ' : ''}${p.stock_quantity !== null && p.stock_quantity !== undefined ? `<span class="badge">Estoque: ${p.stock_quantity}</span> ` : ''}${p.sold_out_date && String(p.sold_out_date).slice(0,10) === new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }) ? '<span class="badge">Esgotado hoje</span> ' : ''}${BRL(p.price_cents)} <button class="ghost small" type="button" onclick="editProduct(${p.id})">Editar</button>
    <button class="ghost small" type="button" onclick="delProduct(${p.id})">Remover</button></span></div>`).join('');
}
window.editProduct = (id) => {
  const p = data.products.find((x) => x.id === id);
  if (!p) { $('pMsg').textContent = 'Produto não encontrado — recarregue a página.'; return; }
  $('pId').value = p.id; $('pName').value = p.name; $('pDesc').value = p.description; $('pCat').value = p.category;
  $('pPrice').value = (p.price_cents / 100).toFixed(2); $('pImg').value = p.image_key || ''; $('pImgFile').value = ''; setPhotoPreview(p.image_key || '');
  $('pFrom').checked = p.price_from; $('pActive').checked = p.active; $('pTurbine').checked = !!p.turbine; $('pStock').value = p.stock_quantity ?? ''; $('pSoldOutToday').checked = !!p.sold_out_date && String(p.sold_out_date).slice(0,10) === new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  $('pFormTitle').textContent = 'Editar produto: ' + p.name;
  $('pMsg').textContent = 'Editando "' + p.name + '" — altere o que quiser e clique em "Salvar produto". Para voltar a adicionar um produto novo, clique em "Cancelar / Novo produto".';
  productDirty = true;
  document.getElementById('tab-menu').scrollIntoView();
};
window.delProduct = async (id) => {
  const p = data.products.find((x) => x.id === id);
  if (!confirm(`Remover "${p ? p.name : 'este produto'}" do cardápio?`)) return;
  try {
    await api(`/api/admin/products/${id}`, { method: 'DELETE' });
    $('pMsg').textContent = 'Produto removido do cardápio.';
    if (Number($('pId').value) === id) resetProductForm();
    load();
  } catch (e) { $('pMsg').textContent = 'Não consegui remover: ' + e.message; }
};
$('pSave').onclick = async () => {
  try {
    const r = await api('/api/admin/products', { method: 'POST', body: JSON.stringify({
      id: $('pId').value ? Number($('pId').value) : undefined, name: $('pName').value, description: $('pDesc').value,
      category: $('pCat').value, price_cents: Math.round(Number($('pPrice').value) * 100),
      price_from: $('pFrom').checked, active: $('pActive').checked, image_key: $('pImg').value, turbine: $('pTurbine').checked, stock_quantity: $('pStock').value === '' ? null : Number($('pStock').value), sold_out_today: $('pSoldOutToday').checked,
    }) });
    $('pMsg').textContent = `Produto "${r.product.name}" salvo.`;
    resetProductForm();
    load();
  } catch (e) { $('pMsg').textContent = 'Não consegui salvar: ' + e.message; }
};
$('pCancel').onclick = () => { resetProductForm(); $('pMsg').textContent = 'Formulário limpo — pronto para adicionar um produto novo.'; };
// Qualquer digitação no formulário do produto impede o refresh de 15 s de
// redesenhar a lista e atrapalhar a edição.
['pName', 'pDesc', 'pCat', 'pPrice', 'pImg', 'pStock'].forEach((id) => $(id).addEventListener('input', () => { productDirty = true; }));

function renderZones() {
  $('zoneList').innerHTML = data.zones.map((z, i) => `
    <div style="border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-bottom:10px">
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <b>Faixa ${i + 1}</b><span class="note">${z.min_km} km a ${z.max_km === null ? 'sem limite' : z.max_km + ' km'} — ${BRL(z.fee_cents)}</span>
        <span style="flex:1"></span>
        <button class="ghost small" type="button" onclick="delZone(${i})" ${data.zones.length <= 1 ? 'disabled' : ''}>Excluir</button>
      </div>
      <div class="two" style="margin-top:8px">
        <div><label>De (km)</label><input type="number" step="0.1" min="0" class="zMin" value="${z.min_km}"></div>
        <div><label>Até (km) — vazio = sem limite</label><input type="number" step="0.1" class="zMax" value="${z.max_km ?? ''}"></div>
        <div><label>Taxa (R$)</label><input type="number" step="0.01" min="0" class="zFee" value="${(z.fee_cents / 100).toFixed(2)}"></div>
      </div>
    </div>`).join('');
}
// Excluir uma faixa fecha o buraco sozinha: a faixa anterior é estendida
// até onde a excluída ia; se for a primeira, a próxima começa em 0 km.
// Nada vai para o servidor até clicar em "Salvar faixas".
window.delZone = (i) => {
  if (data.zones.length <= 1) { $('zoneMsg').textContent = 'Não dá para excluir a última faixa — precisa ter ao menos uma.'; return; }
  const z = data.zones[i];
  const label = `${z.min_km} a ${z.max_km === null ? 'sem limite' : z.max_km + ' km'} — ${BRL(z.fee_cents)}`;
  if (!confirm(`Excluir a faixa ${label}?`)) return;
  if (i > 0) {
    data.zones[i - 1].max_km = z.max_km;
    $('zoneMsg').textContent = `Faixa ${label} excluída. A faixa anterior foi estendida até ${z.max_km === null ? 'sem limite' : z.max_km + ' km'} para não deixar buraco. Clique em "Salvar faixas" para confirmar.`;
  } else {
    data.zones[1].min_km = 0;
    $('zoneMsg').textContent = `Faixa ${label} excluída. A próxima faixa agora começa em 0 km. Clique em "Salvar faixas" para confirmar.`;
  }
  data.zones.splice(i, 1);
  zonesDirty = true;
  renderZones();
};
$('zoneAdd').onclick = () => {
  const last = data.zones[data.zones.length - 1];
  // Se a última faixa estava aberta, fecha ela antes de criar a próxima,
  // senão o salvamento seria recusado ("só a última pode ser aberta").
  if (last && last.max_km === null) last.max_km = Number(last.min_km) + 5;
  const start = last ? last.max_km : 0;
  data.zones.push({ min_km: start, max_km: null, fee_cents: 0 });
  zonesDirty = true;
  renderZones();
  $('zoneMsg').textContent = 'Nova faixa adicionada. Ajuste a taxa e clique em "Salvar faixas".';
};
// Qualquer digitação nas faixas marca como "não salvo" para o refresh
// automático não apagar o que o dono está editando.
$('zoneList').addEventListener('input', () => {
  zonesDirty = true;
  $('zoneMsg').textContent = 'Você tem alterações não salvas — clique em "Salvar faixas".';
});
$('zoneSave').onclick = async () => {
  const mins = [...document.querySelectorAll('.zMin')].map((e) => Number(e.value));
  const maxs = [...document.querySelectorAll('.zMax')].map((e) => (e.value === '' ? null : Number(e.value)));
  const fees = [...document.querySelectorAll('.zFee')].map((e) => Math.round(Number(e.value) * 100));
  if (fees.some((f) => !Number.isFinite(f) || f < 0)) { $('zoneMsg').textContent = 'Informe a taxa (R$) de todas as faixas — só números, sem deixar em branco.'; return; }
  if (mins.some((m) => !Number.isFinite(m) || m < 0) || maxs.some((m) => m !== null && (!Number.isFinite(m) || m <= 0))) { $('zoneMsg').textContent = 'Confira os km de todas as faixas — só números, a partir de 0.'; return; }
  try {
    const r = await api('/api/admin/zones', { method: 'POST', body: JSON.stringify({ zones: mins.map((m, i) => ({ min_km: m, max_km: maxs[i], fee_cents: fees[i] })) }) });
    data.zones = r.zones; zonesDirty = false; renderZones();
    $('zoneMsg').textContent = 'Faixas salvas e já valendo no site: ' + r.zones.map((z) => `${z.min_km} a ${z.max_km === null ? 'sem limite' : z.max_km + ' km'} — ${BRL(z.fee_cents)}`).join('; ') + '.';
  } catch (e) { $('zoneMsg').textContent = e.message; }
};


// ---- clientes ----
const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const fmtDate = (v) => v ? new Date(v).toLocaleDateString('pt-BR') : '—';
const fmtDateTime = (v) => v ? new Date(v).toLocaleString('pt-BR') : '—';
const customerAddress = (c) => [c.street, c.number, c.neighbourhood, c.city].filter(Boolean).join(', ') || 'Sem endereço salvo';
const customerOrders = (c) => (data.orders || []).filter((o) => o.customer_id === c.id || (!o.customer_id && o.customer_phone === c.phone));
const promoWaLink = (c) => {
  const promo = (c.promotion_note || '').trim();
  const text = promo
    ? `Olá, ${c.name}! Aqui é da Pancho Artesanal Burguer. Temos uma promoção para você: ${promo}`
    : `Olá, ${c.name}! Aqui é da Pancho Artesanal Burguer. Temos uma promoção especial para você no seu próximo pedido. Quer que eu te conte?`;
  const phone = String(c.phone || '').replace(/\D/g, '');
  const full = (phone.length === 10 || phone.length === 11) && !phone.startsWith('55') ? '55' + phone : phone;
  return `https://wa.me/${full}?text=${encodeURIComponent(text)}`;
};
function renderCustomers() {
  if (!data || !Array.isArray(data.customers)) return;
  const q = customerQuery.trim().toLowerCase();
  const qDigits = q.replace(/\D/g, '');
  const list = data.customers
    .filter((c) => !q || c.name.toLowerCase().includes(q) || (qDigits && (c.phone || '').includes(qDigits) || (c.email || '').toLowerCase().includes(q)))
    .sort((a, b) => Number(!!b.password_reset_pending) - Number(!!a.password_reset_pending) || a.name.localeCompare(b.name));
  $('customerList').innerHTML = list.map((c) => `
    <article class="card" style="margin-bottom:12px;padding:14px">
      <div class="row"><b>${esc(c.name)}</b><span>${c.password_reset_pending ? '<span class="badge">Senha temporária solicitada</span>' : ''}${c.must_change_password ? ' <span class="badge">Troca de senha pendente</span>' : ''}</span></div>
      <p>${esc(c.phone || 'sem WhatsApp')}${c.email ? ' · ' + esc(c.email) : ''}<br>${esc(customerAddress(c))}<br><span class="note">Cadastro: ${fmtDate(c.created_at)} · Pontos: <b>${c.points_balance || 0}</b></span></p>
      <p><b>${c.orders_count || 0}</b> pedido(s) · Total gasto <b>${BRL(c.total_spent_cents || 0)}</b> · Ticket médio <b>${BRL(c.avg_ticket_cents || 0)}</b><br>
      <span class="note">Último pedido: ${fmtDate(c.last_order_at)}</span></p>
      ${c.notes ? `<p><b>Observações:</b> ${esc(c.notes)}</p>` : ''}
      ${c.promotion_note ? `<p><b>Promoção:</b> ${esc(c.promotion_note)}</p>` : ''}
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button type="button" class="ghost small" onclick="customerDetail(${c.id})">Detalhes / histórico</button>
        <button type="button" class="ghost small" onclick="editCustomer(${c.id})">Editar</button>
        <button type="button" class="ghost small" onclick="adjustPoints(${c.id})">Ajustar pontos</button>
        <button type="button" class="ghost small" onclick="tempPasswordCustomer(${c.id})">Emergência: senha temporária</button>
        <a class="btn ghost small" href="${promoWaLink(c)}" target="_blank" rel="noopener">Enviar promoção no WhatsApp</a>
        <button type="button" class="ghost small" onclick="counterForCustomer(${c.id})">Pedido manual</button>
      </div>
    </article>`).join('') || '<p class="note">Nenhum cliente encontrado.</p>';
  renderCustomerDetail();
}
function renderCustomerDetail() {
  const c = (data.customers || []).find((x) => x.id === selectedCustomerId);
  if (!c) { $('customerDetail').innerHTML = '<p class="note">Clique em “Detalhes / histórico” em um cliente para ver os pedidos dele.</p>'; return; }
  const orders = customerOrders(c);
  $('customerDetail').innerHTML = `
    <article class="card" style="padding:14px">
      <h3 style="margin-top:0">${esc(c.name)} — histórico</h3>
      <p>${esc(c.phone || '')}${c.email ? ' · ' + esc(c.email) : ''} — ${esc(customerAddress(c))} · Pontos: <b>${c.points_balance || 0}</b><br>
      ${c.orders_count || 0} pedido(s) · ${BRL(c.total_spent_cents || 0)} no total · ticket médio ${BRL(c.avg_ticket_cents || 0)} · último pedido ${fmtDate(c.last_order_at)}</p>
      ${orders.map((o) => `<div class="line"><span>#${o.id} — ${fmtDateTime(o.created_at)} — ${esc(o.status)}<br><span class="note">${o.items.map((i) => `${i.qty}x ${esc(i.name)}`).join(', ')}</span></span><span>${BRL(o.total_cents)}</span></div>`).join('') || '<p class="note">Esse cliente ainda não fez pedidos.</p>'}
    </article>`;
}
window.customerDetail = (id) => { selectedCustomerId = id; renderCustomerDetail(); $('customerDetail').scrollIntoView?.({ behavior: 'smooth', block: 'nearest' }); };
function resetCustomerForm() {
  $('cuId').value = ''; $('cuName').value = ''; $('cuPhone').value = ''; $('cuEmail').value = '';
  $('cuStreet').value = ''; $('cuNumber').value = ''; $('cuNeighbourhood').value = '';
  $('cuCity').value = 'Guaramirim'; $('cuNotes').value = ''; $('cuPromo').value = '';
  $('customerFormTitle').textContent = 'Adicionar cliente';
  customerDirty = false;
}
window.editCustomer = (id) => {
  const c = data.customers.find((x) => x.id === id);
  if (!c) { $('cuMsg').textContent = 'Cliente não encontrado — recarregue a página.'; return; }
  $('cuId').value = c.id; $('cuName').value = c.name; $('cuPhone').value = c.phone || ''; $('cuEmail').value = c.email || '';
  $('cuStreet').value = c.street || ''; $('cuNumber').value = c.number || '';
  $('cuNeighbourhood').value = c.neighbourhood || ''; $('cuCity').value = c.city || 'Guaramirim';
  $('cuNotes').value = c.notes || ''; $('cuPromo').value = c.promotion_note || '';
  $('customerFormTitle').textContent = 'Editar cliente: ' + c.name;
  $('cuMsg').textContent = 'Editando "' + c.name + '". Para cadastrar outro cliente, clique em "Cancelar / Novo cliente".';
  $('cuTempLink').innerHTML = '';
  customerDirty = true;
  $('customerFormTitle').scrollIntoView?.({ behavior: 'smooth' });
};
window.tempPasswordCustomer = async (id) => {
  const c = data.customers.find((x) => x.id === id);
  if (!c) return;
  if (!confirm(`Gerar uma nova senha temporária para ${c.name}? A anterior deixa de valer.`)) return;
  try {
    const r = await api(`/api/admin/customers/${id}/temp-password`, { method: 'POST' });
    $('cuMsg').textContent = r.message;
    $('cuTempLink').innerHTML = `<a class="btn" href="${r.whatsapp_link}" target="_blank" rel="noopener">Enviar senha temporária no WhatsApp de ${esc(c.name)}</a>`;
    $('cuTempLink').scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
    load(true);
  } catch (e) { $('cuMsg').textContent = 'Não consegui gerar: ' + e.message; }
};
window.adjustPoints = async (id) => {
  const c = data.customers.find((x) => x.id === id);
  const v = prompt(`Ajustar pontos de ${c.name} (saldo atual: ${c.points_balance || 0}). Digite quantos adicionar, ou negativo para retirar:`, '');
  if (v === null || v.trim() === '') return;
  const note = prompt('Motivo do ajuste (fica registrado):', 'Ajuste manual do dono') || 'Ajuste manual do dono';
  try {
    const r = await api(`/api/admin/customers/${id}/points`, { method: 'POST', body: JSON.stringify({ points: Number(v), note }) });
    $('cuMsg').textContent = `Pontos ajustados. Novo saldo de ${c.name}: ${r.points_balance}.`;
    load(true);
  } catch (e) { $('cuMsg').textContent = 'Não consegui ajustar: ' + e.message; }
};
window.counterForCustomer = (id) => {
  document.querySelector('[data-tab="counter"]').click();
  cPick(id);
};
$('customerSearch').oninput = () => { customerQuery = $('customerSearch').value; renderCustomers(); };
['cuName', 'cuPhone', 'cuEmail', 'cuStreet', 'cuNumber', 'cuNeighbourhood', 'cuCity', 'cuNotes', 'cuPromo'].forEach((id) => $(id).addEventListener('input', () => { customerDirty = true; }));
$('cuCancel').onclick = () => { resetCustomerForm(); $('cuMsg').textContent = 'Formulário limpo — pronto para adicionar um cliente novo.'; $('cuTempLink').innerHTML = ''; };
$('cuSave').onclick = async () => {
  try {
    const r = await api('/api/admin/customers', { method: 'POST', body: JSON.stringify({
      id: $('cuId').value ? Number($('cuId').value) : undefined,
      name: $('cuName').value, phone: $('cuPhone').value, email: $('cuEmail').value,
      street: $('cuStreet').value, number: $('cuNumber').value,
      neighbourhood: $('cuNeighbourhood').value, city: $('cuCity').value,
      notes: $('cuNotes').value, promotion_note: $('cuPromo').value,
    }) });
    $('cuMsg').textContent = r.message || 'Cliente salvo.';
    $('cuTempLink').innerHTML = r.temp_password_whatsapp_link
      ? `<a class="btn" href="${r.temp_password_whatsapp_link}" target="_blank" rel="noopener">Enviar senha temporária no WhatsApp do cliente</a>`
      : '';
    const savedId = r.customer && r.customer.id;
    resetCustomerForm();
    if (savedId) selectedCustomerId = savedId;
    await load(true);
  } catch (e) { $('cuMsg').textContent = 'Não consegui salvar: ' + e.message; }
};

function renderSettings() {
  const s = data.settings;
  $('sWhatsapp').value = s.whatsapp; $('sPixKey').value = s.pix_key; $('sPixName').value = s.pix_name;
  $('sLat').value = s.shop_lat; $('sLng').value = s.shop_lng; $('sAddress').value = s.address; $('sHours').value = s.hours;
  const integ = data.integrations || {};
  $('sMercadoPagoStatus').textContent = integ.mercado_pago_configured
    ? `Pix automático ATIVO via Mercado Pago. Webhook ${integ.mercado_pago_webhook_secret_configured ? 'com segredo configurado' : 'sem segredo — configure MERCADO_PAGO_WEBHOOK_SECRET no Render'}. Pix não pago expira em ${integ.pix_expires_minutes || 30} min.`
    : 'Pix automático ainda NÃO configurado: falta a conta/aplicação Mercado Pago da Pancho e colar o token no Render. Enquanto isso vale o Pix manual abaixo.';
  $('sMapsStatus').textContent = integ.google_maps_configured
    ? 'Rota de rua via Google Maps ATIVA (chave configurada no Render).'
    : 'Rota de rua via OSRM/OpenStreetMap (sem chave, uso leve com cache). Para volume real, configure GOOGLE_MAPS_API_KEY no Render.';
  if (!document.activeElement || document.activeElement.id !== 'sReceiptWidth') $('sReceiptWidth').value = String(s.receipt_width_mm || '80');
  $('sReceiptTest').href = `/receipt/test?width=${$('sReceiptWidth').value}`;
  if ($('readinessList')) $('readinessList').innerHTML = (data.readiness || []).map((r) => `<div class="line"><span>${r.done ? '✓' : '○'} ${r.label}<br><span class="note">${r.hint || ''}</span></span><span>${r.done ? 'Pronto' : 'Pendente'}</span></div>`).join('');
  const activeId = document.activeElement && document.activeElement.id;
  if (!['sPrepMinutes','sMinOrder','sMinOrderFar','sMinOrderFarKm'].includes(activeId)) {
    $('sPrepMinutes').value = s.prep_minutes ?? 25;
    $('sMinOrder').value = ((Number(s.min_order_cents) || 0) / 100).toFixed(2);
    $('sMinOrderFar').value = ((Number(s.min_order_far_cents) || 0) / 100).toFixed(2);
    $('sMinOrderFarKm').value = s.min_order_far_km ?? 15;
  }
  $('sShopPointConfirmed').checked = String(s.shop_point_confirmed) === 'true';
  $('sPhotosReal').checked = String(s.photos_real_confirmed) === 'true';
  $('sDomainConfigured').checked = String(s.domain_configured) === 'true';
  $('sHostingPaid').checked = String(s.hosting_paid) === 'true';
  if (document.activeElement && document.activeElement.id && document.activeElement.id.startsWith('sPoints')) return;
  $('sPointsEnabled').checked = String(s.points_enabled) === 'true';
  $('sPointsPerReal').value = s.points_per_real ?? 1;
  $('sPointsValue').value = ((Number(s.points_discount_cents_per_point) || 2) / 100).toFixed(2);
  $('sPointsMin').value = s.points_min_redeem ?? 200;
  $('sPointsValidity').value = s.points_validity_days ?? 180;
  $('sPointsMaxPercent').value = s.points_max_discount_percent ?? 10;
  updatePointsEquivalence();
}
function updatePointsEquivalence() {
  const perReal = Number($('sPointsPerReal').value || 0);
  const valueCents = Math.round(Number($('sPointsValue').value || 0) * 100);
  const pct = perReal * valueCents;
  const min = Number($('sPointsMin').value || 0);
  $('sPointsEquivalence').textContent = `Custo dessa regra: ${pct.toFixed(2).replace('.', ',')}% de cashback. Ex.: cliente que gasta R$ 60,00 ganha ${Math.floor(60 * perReal)} pontos = ${BRL(Math.floor(60 * perReal) * valueCents)} de desconto futuro. Mínimo para resgatar: ${min} pontos (${BRL(min * valueCents)}).`;
}
['sPointsPerReal', 'sPointsValue', 'sPointsMin'].forEach((id) => $(id).addEventListener('input', updatePointsEquivalence));
$('sReceiptWidth').onchange = () => { $('sReceiptTest').href = `/receipt/test?width=${$('sReceiptWidth').value}`; };
$('sSave').onclick = async () => {
  await api('/api/admin/settings', { method: 'POST', body: JSON.stringify({
    whatsapp: $('sWhatsapp').value, pix_key: $('sPixKey').value, pix_name: $('sPixName').value,
    shop_lat: $('sLat').value, shop_lng: $('sLng').value, address: $('sAddress').value, hours: $('sHours').value,
    points_enabled: $('sPointsEnabled').checked ? 'true' : 'false',
    points_per_real: $('sPointsPerReal').value,
    points_discount_cents_per_point: Math.round(Number($('sPointsValue').value || 0) * 100),
    points_min_redeem: $('sPointsMin').value,
    points_validity_days: $('sPointsValidity').value,
    points_max_discount_percent: $('sPointsMaxPercent').value,
    receipt_width_mm: $('sReceiptWidth').value,
    prep_minutes: $('sPrepMinutes').value,
    min_order_cents: Math.round(Number($('sMinOrder').value || 0) * 100),
    min_order_far_cents: Math.round(Number($('sMinOrderFar').value || 0) * 100),
    min_order_far_km: $('sMinOrderFarKm').value,
    shop_point_confirmed: $('sShopPointConfirmed').checked ? 'true' : 'false',
    photos_real_confirmed: $('sPhotosReal').checked ? 'true' : 'false',
    domain_configured: $('sDomainConfigured').checked ? 'true' : 'false',
    hosting_paid: $('sHostingPaid').checked ? 'true' : 'false',
  }) });
  $('sMsg').textContent = 'Ajustes salvos.';
};

// ---- balcão ----
function renderCounterCats() {
  const cats = ['Todos', ...new Set(data.products.map((p) => p.category))];
  $('cCats').innerHTML = cats.map((c) => `<button type="button" data-cat="${c}" class="${counterCat === c ? 'active' : ''}">${c}</button>`).join('');
  document.querySelectorAll('#cCats button').forEach((b) => (b.onclick = () => { counterCat = b.dataset.cat; renderCounterItems(); renderCounterCats(); }));
  renderCounterItems();
}
function renderCounterItems() {
  const list = data.products.filter((p) => (counterCat === 'Todos' || p.category === counterCat));
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' });
  const unavailable = (p) => !p.active || (p.sold_out_date && String(p.sold_out_date).slice(0,10) === today) || (p.stock_quantity !== null && p.stock_quantity !== undefined && Number(p.stock_quantity) <= 0);
  $('cItems').innerHTML = list.map((p) => `<div class="line"><span>${p.name} — ${BRL(p.price_cents)}${unavailable(p) ? ' <span class="badge">Esgotado</span>' : p.stock_quantity !== null && p.stock_quantity !== undefined ? ` <span class="note">(estoque ${p.stock_quantity})</span>` : ''}</span><span><button class="ghost small" type="button" ${unavailable(p) ? 'disabled' : ''} onclick="cAdd(${p.id})">+ Adicionar</button> ${counterCart[p.id] || 0}</span></div>`).join('');
  const total = Object.entries(counterCart).reduce((a, [id, q]) => a + data.products.find((x) => x.id === Number(id)).price_cents * q, 0);
  $('cTotal').textContent = BRL(total);
}
window.cAdd = (id) => {
  const p = data.products.find((x) => x.id === Number(id));
  if (p && p.stock_quantity !== null && p.stock_quantity !== undefined && (counterCart[id] || 0) + 1 > Number(p.stock_quantity)) { alert(`Só restam ${p.stock_quantity} desse item.`); return; }
  counterCart[id] = (counterCart[id] || 0) + 1; renderCounterItems();
};
$('cSearch').oninput = () => {
  const q = $('cSearch').value.toLowerCase();
  const hits = q ? data.customers.filter((c) => (c.name + ' ' + c.phone).toLowerCase().includes(q)).slice(0, 5) : [];
  $('cResults').innerHTML = hits.map((c) => `<div class="line"><span>${c.name} — ${c.phone}</span><button class="ghost small" type="button" onclick="cPick(${c.id})">Usar</button></div>`).join('');
};
window.cPick = (id) => {
  counterCustomer = data.customers.find((c) => c.id === id);
  $('cName').value = counterCustomer.name; $('cPhone').value = counterCustomer.phone;
  $('cAddress').value = [counterCustomer.street, counterCustomer.number, counterCustomer.neighbourhood, counterCustomer.city].filter(Boolean).join(', ');
  $('cResults').innerHTML = '';
};
$('cPay').onchange = () => $('cCashBox').classList.toggle('hidden', $('cPay').value !== 'cash');
$('cCreate').onclick = async () => {
  try {
    const r = await api('/api/admin/orders', { method: 'POST', body: JSON.stringify({
      customer_id: counterCustomer?.id, customer_name: $('cName').value, customer_phone: $('cPhone').value,
      address_text: $('cAddress').value,
      items: Object.entries(counterCart).map(([id, qty]) => ({ id: Number(id), qty })),
      payment_method: $('cPay').value,
      cash_amount_cents: $('cPay').value === 'cash' ? Math.round(Number($('cCash').value || 0) * 100) : null,
      manual_fee_cents: $('cManualFee').value ? Math.round(Number($('cManualFee').value) * 100) : null,
      client_request_id: counterRequestId || (counterRequestId = (crypto.randomUUID ? crypto.randomUUID() : `counter-${Date.now()}-${Math.random().toString(16).slice(2)}`)),
    }) });
    counterRequestId = null;
    counterCart = {}; counterCustomer = null;
    $('cSearch').value = ''; $('cResults').innerHTML = '';
    $('cName').value = ''; $('cPhone').value = ''; $('cAddress').value = '';
    $('cCash').value = ''; $('cManualFee').value = '';
    $('cPay').value = 'pix'; $('cCashBox').classList.add('hidden');
    counterCat = 'Todos';
    renderCounterItems(); renderCounterCats();
    $('cMsg').textContent = `Pedido #${r.order_id} registrado — total ${BRL(r.total_cents)}. Formulário limpo para o próximo pedido.`;
    load();
  } catch (e) { $('cMsg').textContent = e.message; }
};

// ---- estoque de insumos & gestão ----
let invData = null, invMonth = '', invDirty = false, recipeDraft = [], recipeProductId = null;
let invCategory = 'todas', invStatus = 'todos', invSearch = '';
const escInv = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtQty = (v) => Number(v || 0).toLocaleString('pt-BR', { maximumFractionDigits: 3 });
document.querySelectorAll('#tab-inventory input, #tab-inventory select, #tab-inventory textarea')
  .forEach((el) => el.addEventListener('input', () => { if (!el.classList.contains('inv-filter')) invDirty = true; }));

async function loadInventory(force) {
  if (invDirty && !force) return;
  invData = await api('/api/admin/inventory' + (invMonth ? '?month=' + encodeURIComponent(invMonth) : ''));
  invMonth = invData.month_key;
  renderInventory();
}
const normInv = (v) => String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
function invCategories() { return (invData && invData.categories) || []; }
function invCategoryMeta(id) { return invCategories().find((c) => c.id === id) || { id: 'outros', label: 'Outros', icon: '🧺', color: '#6b7c5e' }; }
function ingredientStatus(i) {
  if (!i.active) return { id: 'inativos', label: 'Inativo', cls: 'off' };
  if (!i.tracking) return { id: 'sem-saldo', label: 'Sem saldo', cls: 'empty' };
  if (i.alert) return { id: 'minimo', label: 'No mínimo', cls: 'warn' };
  return { id: 'ok', label: 'OK', cls: 'ok' };
}
function ingredientOptions(selected, category = 'todas', search = '') {
  const q = normInv(search);
  const list = (invData ? invData.ingredients : []).filter((i) => i.active)
    .filter((i) => category === 'todas' || i.category === category)
    .filter((i) => !q || normInv(`${i.name} ${invCategoryMeta(i.category).label}`).includes(q));
  if (!list.length) return '<option value="">Nenhum insumo nesse filtro</option>';
  return invCategories().map((cat) => {
    const items = list.filter((i) => i.category === cat.id);
    if (!items.length) return '';
    return `<optgroup label="${escInv(cat.icon)} ${escInv(cat.label)}">${items.map((i) =>
      `<option value="${i.id}" ${Number(selected) === i.id ? 'selected' : ''}>${escInv(i.name)} (${escInv(i.unit)})</option>`).join('')}</optgroup>`;
  }).join('');
}
function fillCategorySelect(id, includeAuto) {
  const el = $(id); if (!el) return;
  const current = el.value;
  el.innerHTML = (includeAuto ? '<option value="">Automática pelo nome</option>' : '<option value="todas">Todas as categorias</option>')
    + invCategories().map((c) => `<option value="${c.id}">${escInv(c.icon)} ${escInv(c.label)}</option>`).join('');
  el.value = [...el.options].some((o) => o.value === current) ? current : (includeAuto ? '' : 'todas');
}
function renderIngredientBrowser() {
  if (!invData) return;
  const all = invData.ingredients || [];
  const statuses = [
    ['todos', 'Todos'], ['minimo', 'No mínimo'], ['sem-saldo', 'Sem saldo'], ['ativos', 'Ativos'],
  ];
  $('ingStatusChips').innerHTML = statuses.map(([id, label]) => {
    const count = id === 'todos' ? all.length
      : id === 'ativos' ? all.filter((i) => i.active).length
      : all.filter((i) => ingredientStatus(i).id === id).length;
    return `<button type="button" class="inv-chip ${invStatus === id ? 'active' : ''}" onclick="setInvStatus('${id}')">${label}<span class="count">${count}</span></button>`;
  }).join('');
  const catChip = (id, label, icon) => {
    const items = id === 'todas' ? all : all.filter((i) => i.category === id);
    const alerts = items.filter((i) => i.alert).length;
    return `<button type="button" class="inv-chip ${invCategory === id ? 'active' : ''}" onclick="setInvCategory('${id}')">${icon} ${escInv(label)}<span class="count">${items.length}</span>${alerts ? `<span class="alert-dot">${alerts} alerta${alerts > 1 ? 's' : ''}</span>` : ''}</button>`;
  };
  $('ingCategoryChips').innerHTML = catChip('todas', 'Todas', '✦')
    + invCategories().map((c) => catChip(c.id, c.label, c.icon)).join('');
  const q = normInv(invSearch);
  const visible = all
    .filter((i) => invCategory === 'todas' || i.category === invCategory)
    .filter((i) => invStatus === 'todos' || (invStatus === 'ativos' ? i.active : ingredientStatus(i).id === invStatus))
    .filter((i) => !q || normInv(`${i.name} ${i.supplier || ''} ${invCategoryMeta(i.category).label}`).includes(q));
  if (!visible.length) {
    $('ingredientList').innerHTML = '<div class="inv-empty">Nenhum insumo nesse filtro. Limpe a busca ou toque em outra categoria.</div>';
    return;
  }
  $('ingredientList').innerHTML = invCategories().map((cat) => {
    const items = visible.filter((i) => i.category === cat.id);
    if (!items.length) return '';
    const alerts = items.filter((i) => i.alert).length;
    const noStock = items.filter((i) => !i.tracking && i.active).length;
    return `<section class="inv-group">
      <div class="inv-group-head"><div class="inv-group-icon">${escInv(cat.icon)}</div>
        <div><h4>${escInv(cat.label)}</h4><p>${items.length} insumo(s)${alerts ? ` · ${alerts} no mínimo` : ''}${noStock ? ` · ${noStock} sem saldo` : ''}</p></div></div>
      <div class="inv-cards">${items.map((i) => {
        const st = ingredientStatus(i);
        const pct = i.tracking && Number(i.min_stock) > 0
          ? Math.max(0, Math.min(100, (Number(i.current_stock) / (Number(i.min_stock) * 2)) * 100)) : null;
        return `<article class="inv-card ${i.active ? '' : 'inactive'}" style="--cat:${escInv(cat.color)}">
          <div class="inv-card-top"><h5>${escInv(i.name)}</h5><span class="inv-status ${st.cls}">${st.label}</span></div>
          ${i.tracking
            ? `<div class="inv-balance">${fmtQty(i.current_stock)} <small>${escInv(i.unit)}</small></div>`
            : '<div class="inv-balance no-stock">Sem saldo lançado</div>'}
          ${pct !== null ? `<div class="inv-bar ${st.cls}"><span style="width:${pct}%"></span></div>` : ''}
          <div class="inv-meta">Mínimo ${fmtQty(i.min_stock)} ${escInv(i.unit)} · custo ${BRL(Math.round(i.cost_cents_per_unit))}/${escInv(i.unit)}${i.supplier ? `<br>Fornecedor: ${escInv(i.supplier)}` : ''}${i.coverage_days !== null ? `<br>Cobertura ≈ ${fmtQty(i.coverage_days)} dia(s)` : ''}${i.alert ? `<br><b>Comprar ≈ ${fmtQty(i.suggested_qty)} ${escInv(i.unit)}</b>` : ''}</div>
          <div class="inv-actions">
            <button class="ghost small" type="button" onclick="editIngredient(${i.id})">Editar</button>
            <button class="ghost small" type="button" onclick="quickPurchaseIngredient(${i.id})">Compra</button>
            <button class="ghost small" type="button" onclick="quickLossIngredient(${i.id})">Perda</button>
          </div></article>`;
      }).join('')}</div></section>`;
  }).join('');
}
window.setInvCategory = (id) => { invCategory = id; renderIngredientBrowser(); };
window.setInvStatus = (id) => { invStatus = id; renderIngredientBrowser(); };
window.quickPurchaseIngredient = (id) => {
  const i = invData.ingredients.find((x) => x.id === id); if (!i) return;
  $('purCategory').value = i.category; $('purSearch').value = '';
  refreshPurchaseOptions();
  let row = [...document.querySelectorAll('.pur-item')].find((r) => !r.querySelector('.pur-qty').value);
  if (!row) { addPurchaseItemRow(); row = document.querySelector('.pur-item:last-child'); }
  row.querySelector('.pur-ing').value = String(id);
  row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  row.querySelector('.pur-qty').focus();
};
window.quickLossIngredient = (id) => {
  $('movIngredient').value = String(id); $('movType').value = 'loss';
  $('movIngredient').scrollIntoView({ behavior: 'smooth', block: 'center' });
  $('movQty').focus();
};
function refreshPurchaseOptions() {
  document.querySelectorAll('.pur-item .pur-ing').forEach((sel) => {
    const current = sel.value;
    sel.innerHTML = ingredientOptions(current, $('purCategory').value, $('purSearch').value);
    if ([...sel.options].some((o) => o.value === current)) sel.value = current;
  });
}
function refreshRecipeOptions() {
  const current = $('recipeIngredient').value;
  $('recipeIngredient').innerHTML = ingredientOptions(current, $('recipeCategory').value, $('recipeSearch').value);
  if ([...$('recipeIngredient').options].some((o) => o.value === current)) $('recipeIngredient').value = current;
}
function renderInventory() {
  if (!invData) return;
  $('invEnabled').checked = !!invData.enabled;
  if (!$('invMonth').value) $('invMonth').value = invData.month_key;
  const f = invData.finance;
  $('invFinance').innerHTML = `
    <div class="stat">Compras no mês<b>${BRL(f.purchases_cents)}</b></div>
    <div class="stat">CMV estimado pela ficha<b>${BRL(f.cmv_cents)}</b></div>
    <div class="stat">Perdas no mês<b>${BRL(f.losses_cents)}</b></div>
    <div class="stat">Ajustes/saldo inicial<b>${BRL(f.adjustments_cents)}</b></div>`;
  $('invAlerts').innerHTML = invData.alerts.length
    ? `<div class="inv-cards">${invData.alerts.map((i) => { const cat = invCategoryMeta(i.category); return `<article class="inv-card" style="--cat:${escInv(cat.color)}"><div class="inv-card-top"><h5>${escInv(cat.icon)} ${escInv(i.name)}</h5><span class="inv-status warn">Comprar</span></div><div class="inv-balance">${fmtQty(i.current_stock)} <small>${escInv(i.unit)}</small></div><div class="inv-meta">${escInv(cat.label)} · mínimo ${fmtQty(i.min_stock)} ${escInv(i.unit)}${i.coverage_days !== null ? `<br>Cobertura ≈ ${fmtQty(i.coverage_days)} dia(s)` : ''}<br><b>Comprar ≈ ${fmtQty(i.suggested_qty)} ${escInv(i.unit)}</b></div><div class="inv-actions"><button class="ghost small" type="button" onclick="quickPurchaseIngredient(${i.id})">Lançar compra</button></div></article>`; }).join('')}</div>`
    : '<p class="note">Nenhum alerta. Insumo sem saldo lançado não gera alerta.</p>';
  fillCategorySelect('ingCategory', true); fillCategorySelect('purCategory'); fillCategorySelect('recipeCategory');
  renderIngredientBrowser();
  const currentMov = $('movIngredient').value;
  $('movIngredient').innerHTML = ingredientOptions(currentMov);
  const currentRecipeIng = $('recipeIngredient').value;
  $('recipeIngredient').innerHTML = ingredientOptions(currentRecipeIng, $('recipeCategory').value, $('recipeSearch').value);
  const currentProduct = recipeProductId || $('recipeProduct').value;
  $('recipeProduct').innerHTML = invData.products
    .map((p) => `<option value="${p.id}" ${Number(currentProduct) === p.id ? 'selected' : ''}>${escInv(p.category)} — ${escInv(p.name)} (${BRL(p.price_cents)})</option>`).join('');
  if (!recipeProductId && invData.products.length) {
    recipeProductId = invData.products[0].id;
    recipeDraft = (invData.products[0].recipe || []).map((l) => ({ ...l }));
  }
  renderRecipeDraft();
  if (!$('purItems').children.length) addPurchaseItemRow();
  $('purchaseList').innerHTML = invData.purchases.length
    ? '<h4>Últimas compras registradas</h4>' + invData.purchases.slice(0, 10).map((p) => `<div class="line"><span>${escInv(p.supplier || 'Fornecedor não informado')}${p.invoice_key ? `<br><span class="note">Nota: ${escInv(p.invoice_key)}</span>` : ''}${p.invoice_url ? `<br><a href="${escInv(p.invoice_url)}" target="_blank" rel="noopener">Abrir nota</a>` : ''}</span><span>${BRL(p.total_cents)}<br><span class="note">${new Date(p.created_at).toLocaleString('pt-BR')}</span></span></div>`).join('')
    : '';
  const typeLabels = { purchase: 'Compra', sale: 'Baixa por venda', return: 'Devolução', loss: 'Perda', adjustment: 'Contagem', initial: 'Saldo inicial' };
  $('movementList').innerHTML = invData.movements.length
    ? invData.movements.slice(0, 80).map((m) => `<div class="line"><span>${typeLabels[m.type] || escInv(m.type)} — ${escInv(m.ingredient_name)}${m.order_id ? ' · pedido #' + m.order_id : ''}<br><span class="note">${escInv(m.note || '')}</span></span><span>${Number(m.quantity_delta) > 0 ? '+' : ''}${fmtQty(m.quantity_delta)} ${escInv(m.unit)}<br><span class="note">${new Date(m.created_at).toLocaleString('pt-BR')}</span></span></div>`).join('')
    : '<p class="note">Nenhuma movimentação nesse mês.</p>';
}
window.editIngredient = (id) => {
  const i = invData.ingredients.find((x) => x.id === id);
  if (!i) return;
  $('ingId').value = i.id; $('ingName').value = i.name; $('ingUnit').value = i.unit; $('ingCategory').value = i.category || '';
  $('ingInitial').value = ''; $('ingInitial').disabled = i.tracking;
  $('ingMin').value = i.min_stock; $('ingCost').value = (i.cost_cents_per_unit / 100).toFixed(4);
  $('ingSupplier').value = i.supplier || ''; $('ingActive').checked = !!i.active;
  $('ingFormTitle').textContent = 'Editar insumo: ' + i.name;
  invDirty = true;
  $('ingFormTitle').scrollIntoView({ behavior: 'smooth', block: 'start' });
  $('ingName').focus();
};
function clearIngredientForm() {
  $('ingId').value = ''; $('ingName').value = ''; $('ingUnit').value = 'un'; $('ingCategory').value = '';
  $('ingInitial').value = ''; $('ingInitial').disabled = false;
  $('ingMin').value = 0; $('ingCost').value = ''; $('ingSupplier').value = '';
  $('ingActive').checked = true; $('ingFormTitle').textContent = 'Adicionar / editar insumo';
}
$('ingCancel').onclick = () => { clearIngredientForm(); invDirty = false; };
$('ingSave').onclick = async () => {
  try {
    await api('/api/admin/ingredients', { method: 'POST', body: JSON.stringify({
      id: $('ingId').value ? Number($('ingId').value) : null,
      name: $('ingName').value, unit: $('ingUnit').value, category: $('ingCategory').value || null,
      initial_stock: $('ingInitial').value === '' ? null : Number($('ingInitial').value),
      min_stock: Number($('ingMin').value || 0),
      cost_cents_per_unit: Number($('ingCost').value || 0) * 100,
      supplier: $('ingSupplier').value, active: $('ingActive').checked,
    }) });
    clearIngredientForm(); invDirty = false;
    $('invMsg').textContent = 'Insumo salvo.';
    await loadInventory(true);
  } catch (e) { $('invMsg').textContent = e.message; }
};
$('invToggleSave').onclick = async () => {
  try {
    const r = await api('/api/admin/inventory/toggle', { method: 'POST', body: JSON.stringify({ enabled: $('invEnabled').checked }) });
    invDirty = false;
    $('invMsg').textContent = r.enabled
      ? 'Controle ativado: pedidos aceitos para preparo baixam os insumos com saldo lançado.'
      : 'Controle desligado: nenhum insumo baixa nos pedidos.';
    await loadInventory(true);
  } catch (e) { $('invMsg').textContent = e.message; }
};
$('invMonth').onchange = async () => { invMonth = $('invMonth').value; invDirty = false; await loadInventory(true); };

function addPurchaseItemRow() {
  const row = document.createElement('div');
  row.className = 'two pur-item';
  row.innerHTML = `<div><label>Insumo comprado</label><select class="pur-ing">${ingredientOptions('', $('purCategory') ? $('purCategory').value : 'todas', $('purSearch') ? $('purSearch').value : '')}</select>
      <label>Quantidade que entrou</label><input class="pur-qty" type="number" step="0.001" min="0"></div>
    <div><label>Valor total desse item (R$)</label><input class="pur-total" type="number" step="0.01" min="0">
      <p style="margin-top:12px"><button type="button" class="ghost small pur-remove">Remover item</button></p></div>`;
  row.querySelector('.pur-remove').onclick = () => { row.remove(); invDirty = true; };
  row.addEventListener('input', () => { invDirty = true; });
  $('purItems').appendChild(row);
}
$('purAddItem').onclick = () => { addPurchaseItemRow(); invDirty = true; };
$('purSave').onclick = async () => {
  try {
    const items = [...document.querySelectorAll('.pur-item')].map((row) => ({
      ingredient_id: Number(row.querySelector('.pur-ing').value),
      quantity: Number(row.querySelector('.pur-qty').value),
      total_cents: Math.round(Number(row.querySelector('.pur-total').value || 0) * 100),
    })).filter((it) => it.ingredient_id && it.quantity > 0);
    await api('/api/admin/stock-purchases', { method: 'POST', body: JSON.stringify({
      supplier: $('purSupplier').value, invoice_key: $('purInvoiceKey').value,
      invoice_url: $('purInvoiceUrl').value, notes: $('purNotes').value, items,
    }) });
    $('purSupplier').value = ''; $('purInvoiceKey').value = ''; $('purInvoiceUrl').value = ''; $('purNotes').value = '';
    $('purItems').innerHTML = ''; invDirty = false;
    $('purMsg').textContent = 'Compra registrada e entrada feita no estoque.';
    await loadInventory(true);
  } catch (e) { $('purMsg').textContent = e.message; }
};
$('movSave').onclick = async () => {
  try {
    const type = $('movType').value;
    await api('/api/admin/stock-movements', { method: 'POST', body: JSON.stringify({
      ingredient_id: Number($('movIngredient').value), type,
      quantity: type === 'loss' ? Number($('movQty').value) : null,
      counted_stock: type === 'adjustment' ? Number($('movQty').value) : null,
      note: $('movNote').value,
    }) });
    $('movQty').value = ''; $('movNote').value = ''; invDirty = false;
    $('movMsg').textContent = 'Movimentação registrada.';
    await loadInventory(true);
  } catch (e) { $('movMsg').textContent = e.message; }
};
function renderRecipeDraft() {
  const product = invData && invData.products.find((p) => p.id === Number(recipeProductId));
  $('recipeCost').textContent = product
    ? (product.recipe_cost_cents === null
      ? 'Sem ficha salva ainda para esse produto.'
      : `Custo estimado da ficha salva: ${BRL(product.recipe_cost_cents)} · margem ${BRL(product.margin_cents)} (${fmtQty(product.margin_percent)}%) sobre ${BRL(product.price_cents)}.`)
    : '';
  $('recipeLines').innerHTML = recipeDraft.length
    ? recipeDraft.map((l, idx) => `<div class="line"><span>${escInv(invCategoryMeta(l.ingredient_category).icon)} <b>${escInv(l.ingredient_name)}</b> <span class="note">${escInv(invCategoryMeta(l.ingredient_category).label)}</span> — ${fmtQty(l.quantity)} ${escInv(l.unit)}</span><button class="ghost small" type="button" onclick="removeRecipeLine(${idx})">Remover</button></div>`).join('')
    : '<p class="note">Ficha vazia: esse produto não baixa insumo.</p>';
}
window.removeRecipeLine = (idx) => { recipeDraft.splice(idx, 1); invDirty = true; renderRecipeDraft(); };
$('recipeProduct').onchange = () => {
  recipeProductId = Number($('recipeProduct').value);
  const product = invData.products.find((p) => p.id === recipeProductId);
  recipeDraft = product ? (product.recipe || []).map((l) => ({ ...l })) : [];
  invDirty = false;
  renderRecipeDraft();
};
$('recipeAdd').onclick = () => {
  const ingredientId = Number($('recipeIngredient').value);
  const quantity = Number($('recipeQty').value);
  const ingredient = invData.ingredients.find((i) => i.id === ingredientId);
  if (!ingredient || !(quantity > 0)) { $('recipeMsg').textContent = 'Escolha o insumo e a quantidade.'; return; }
  const existing = recipeDraft.find((l) => l.ingredient_id === ingredientId);
  if (existing) existing.quantity = quantity;
  else recipeDraft.push({ ingredient_id: ingredientId, ingredient_name: ingredient.name, ingredient_category: ingredient.category, unit: ingredient.unit, quantity });
  $('recipeQty').value = ''; invDirty = true;
  $('recipeMsg').textContent = '';
  renderRecipeDraft();
};
$('recipeSave').onclick = async () => {
  try {
    await api(`/api/admin/products/${recipeProductId}/recipe`, { method: 'POST', body: JSON.stringify({
      lines: recipeDraft.map((l) => ({ ingredient_id: l.ingredient_id, quantity: l.quantity })),
    }) });
    invDirty = false;
    $('recipeMsg').textContent = 'Ficha técnica salva.';
    await loadInventory(true);
  } catch (e) { $('recipeMsg').textContent = e.message; }
};

$('ingSearch').addEventListener('input', () => { invSearch = $('ingSearch').value; renderIngredientBrowser(); });
$('ingNewTop').onclick = () => { clearIngredientForm(); $('ingFormTitle').scrollIntoView({ behavior: 'smooth' }); $('ingName').focus(); };
$('purCategory').addEventListener('change', refreshPurchaseOptions);
$('purSearch').addEventListener('input', refreshPurchaseOptions);
$('recipeCategory').addEventListener('change', refreshRecipeOptions);
$('recipeSearch').addEventListener('input', refreshRecipeOptions);
