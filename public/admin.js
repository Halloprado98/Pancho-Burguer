// Pancho — painel do dono
const BRL = (c) => (c / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const $ = (id) => document.getElementById(id);
let data = null, stage = 'open', counterCart = {}, counterCustomer = null, counterCat = 'Todos', zonesDirty = false, productDirty = false, selMonth = '';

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
  ['orders', 'finance', 'menu', 'zones', 'settings', 'counter'].forEach((t) => $('tab-' + t).classList.toggle('hidden', t !== b.dataset.tab));
}));

async function load(quiet) {
  data = await api('/api/admin/data' + (selMonth ? '?month=' + encodeURIComponent(selMonth) : ''));
  renderOrders(); renderFinance();
  // Não redesenha o cardápio enquanto o dono está editando um produto.
  if (!productDirty) renderMenu();
  // Não redesenha as faixas enquanto o dono está editando: o refresh
  // automático de 15 s apagava a taxa digitada antes de salvar.
  if (!zonesDirty) renderZones();
  renderSettings(); renderCounterCats();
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
      <div class="line"><span>Taxa</span><span>${o.delivery_fee_cents === null ? 'a combinar no WhatsApp' : BRL(o.delivery_fee_cents)}</span></div>
      <div class="total"><span>Total</span><span>${BRL(o.total_cents)}</span></div>
      <p>Pagamento: ${o.payment_method === 'pix' ? (o.pix_confirmed ? '<b>PAGO COM PIX ✓</b>' : 'Pix — aguardando confirmação') : o.payment_method === 'cash' ? `Dinheiro — troco de ${BRL(o.change_cents || 0)}` : 'Cartão na maquininha'}</p>
      <p class="note">Criado: ${new Date(o.created_at).toLocaleString('pt-BR')}${o.printed_at ? ` — Comanda impressa às ${new Date(o.printed_at).toLocaleTimeString('pt-BR')}` : ''}</p>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        ${o.payment_method === 'pix' && !o.pix_confirmed ? `<button type="button" onclick="confirmPix(${o.id})">Confirmar Pix recebido</button>` : ''}
        ${o.status === 'new' ? `<button type="button" onclick="setStatus(${o.id},'preparing')">Aceitar e preparar</button>` : ''}
        ${o.status === 'preparing' ? `<button type="button" onclick="setStatus(${o.id},'out')">Saiu para entrega</button>` : ''}
        ${o.status === 'out' ? `<button type="button" onclick="setStatus(${o.id},'delivered')">Entregue</button>` : ''}
        ${['new', 'preparing', 'out'].includes(o.status) ? `<button type="button" class="ghost" onclick="setStatus(${o.id},'cancelled')">Cancelar</button>` : ''}
        <a class="btn ghost" href="/receipt/${o.id}" target="_blank" rel="noopener" onclick="markPrinted(${o.id})">Imprimir comanda (80mm)</a>
        <a class="btn ghost" href="${o.whatsapp_link}" target="_blank" rel="noopener">Avisar o cliente no WhatsApp</a>
      </div>
    </article>`).join('') || '<p class="note">Nenhum pedido nessa etapa.</p>';
}
window.setStatus = async (id, s) => { try { await api(`/api/admin/orders/${id}/status`, { method: 'POST', body: JSON.stringify({ status: s }) }); load(); } catch (e) { alert(e.message); } };
window.confirmPix = async (id) => { await api(`/api/admin/orders/${id}/confirm-pix`, { method: 'POST' }); load(); };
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
  $('pFrom').checked = false; $('pActive').checked = true;
  $('pFormTitle').textContent = 'Adicionar produto';
  productDirty = false;
}
function renderMenu() {
  $('catsList').innerHTML = [...new Set(data.products.map((p) => p.category))].map((c) => `<option value="${c}">`).join('');
  $('menuList').innerHTML = data.products.map((p) => `
    <div class="line"><span><b>${p.name}</b> — ${p.category}<br><span class="note">${p.description}</span></span>
    <span>${BRL(p.price_cents)} <button class="ghost small" type="button" onclick="editProduct(${p.id})">Editar</button>
    <button class="ghost small" type="button" onclick="delProduct(${p.id})">Remover</button></span></div>`).join('');
}
window.editProduct = (id) => {
  const p = data.products.find((x) => x.id === id);
  if (!p) { $('pMsg').textContent = 'Produto não encontrado — recarregue a página.'; return; }
  $('pId').value = p.id; $('pName').value = p.name; $('pDesc').value = p.description; $('pCat').value = p.category;
  $('pPrice').value = (p.price_cents / 100).toFixed(2); $('pImg').value = p.image_key || ''; $('pImgFile').value = ''; setPhotoPreview(p.image_key || '');
  $('pFrom').checked = p.price_from; $('pActive').checked = p.active;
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
      price_from: $('pFrom').checked, active: $('pActive').checked, image_key: $('pImg').value,
    }) });
    $('pMsg').textContent = `Produto "${r.product.name}" salvo.`;
    resetProductForm();
    load();
  } catch (e) { $('pMsg').textContent = 'Não consegui salvar: ' + e.message; }
};
$('pCancel').onclick = () => { resetProductForm(); $('pMsg').textContent = 'Formulário limpo — pronto para adicionar um produto novo.'; };
// Qualquer digitação no formulário do produto impede o refresh de 15 s de
// redesenhar a lista e atrapalhar a edição.
['pName', 'pDesc', 'pCat', 'pPrice', 'pImg'].forEach((id) => $(id).addEventListener('input', () => { productDirty = true; }));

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
    $('zoneMsg').textContent = 'Faixas salvas: ' + r.zones.map((z) => `${z.min_km} a ${z.max_km === null ? 'sem limite' : z.max_km + ' km'} — ${BRL(z.fee_cents)}`).join('; ') + '.';
  } catch (e) { $('zoneMsg').textContent = e.message; }
};

function renderSettings() {
  const s = data.settings;
  $('sWhatsapp').value = s.whatsapp; $('sPixKey').value = s.pix_key; $('sPixName').value = s.pix_name;
  $('sLat').value = s.shop_lat; $('sLng').value = s.shop_lng; $('sAddress').value = s.address; $('sHours').value = s.hours;
}
$('sSave').onclick = async () => {
  await api('/api/admin/settings', { method: 'POST', body: JSON.stringify({
    whatsapp: $('sWhatsapp').value, pix_key: $('sPixKey').value, pix_name: $('sPixName').value,
    shop_lat: $('sLat').value, shop_lng: $('sLng').value, address: $('sAddress').value, hours: $('sHours').value,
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
  $('cItems').innerHTML = list.map((p) => `<div class="line"><span>${p.name} — ${BRL(p.price_cents)}</span><span><button class="ghost small" type="button" onclick="cAdd(${p.id})">+ Adicionar</button> ${counterCart[p.id] || 0}</span></div>`).join('');
  const total = Object.entries(counterCart).reduce((a, [id, q]) => a + data.products.find((x) => x.id === Number(id)).price_cents * q, 0);
  $('cTotal').textContent = BRL(total);
}
window.cAdd = (id) => { counterCart[id] = (counterCart[id] || 0) + 1; renderCounterItems(); };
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
    }) });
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
