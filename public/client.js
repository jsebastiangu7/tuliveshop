/** Ícono SVG (public/icons.svg, Lucide). Uso: ic('store') + ' Tienda' */
const ic = (n) => '<svg class="ic" aria-hidden="true"><use href="/icons.svg?v=2#' + n + '"/></svg>';
let token = localStorage.getItem('pk_token') || '';
let user = JSON.parse(localStorage.getItem('pk_user') || 'null');
let slug = new URLSearchParams(location.search).get('t') || localStorage.getItem('pk_slug') || 'ttshop';

const $ = id => document.getElementById(id);
function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 3000);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    ...opts,
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(opts.headers || {}) },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 403 && data.code === 'store_hidden') return storeHidden();
  if (!res.ok) throw new Error(data.error || 'Error ' + res.status);
  return data;
}
// La tienda fue ocultada por la plataforma: se quita de la lista y se pasa a otra, o se cierra la sesión
let _storeHiddenDone = false;
function storeHidden() {
  if (_storeHiddenDone) throw new Error('Tienda no disponible'); // varias peticiones fallan a la vez: un solo aviso
  _storeHiddenDone = true;
  const left = getStores().filter(s => s.slug !== slug);
  if (left.length) {
    localStorage.setItem('pk_stores', JSON.stringify(left));
    alert('Esta tienda no está disponible por ahora. Te llevamos a otra de tus tiendas.');
    switchStore(left[0].slug);
  } else {
    alert('Tu tienda no está disponible por ahora. Comunícate con la tienda.');
    logout();
  }
  throw new Error('Tienda no disponible');
}

const STATUS = { draft: 'Borrador', pending_confirm: 'Por confirmar', apartada: 'Apartada', paid: 'Pagada', shipped: 'Enviada', delivered: 'Entregada', canceled: 'Cancelada', expired: 'Vencida' };
const STATUS_CLASS = { draft: 'badge-warn', pending_confirm: 'badge-warn', apartada: 'badge-warn', paid: 'badge-ok', shipped: 'badge-ok', delivered: 'badge-ok', canceled: 'badge-danger', expired: 'badge-danger' };
const money = n => new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 }).format(Number(n) || 0);

function init() {
  const saved = localStorage.getItem('theme');
  const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = saved || (prefersDark ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme', theme);
  $('themeBtn').innerHTML = ic(theme === 'dark' ? 'moon' : 'sun');

  if (user && token) showDashboard();
  else showLogin();
}

function showLogin() {
  location.replace('/?login=client'); // el acceso de clientes vive en la página principal
}

function showDashboard() {
  $('view-login').style.display = 'none';
  $('view-dashboard').style.display = 'block';
  $('userName').innerHTML = ic('user') + '<span class="uname">' + escH(user.name || 'Cliente') + '</span>';
  renderStoreSwitch();
  $('welcomeName').textContent = user.name || 'Cliente';
  const cur = myStores().find(x => x.slug === slug);
  $('storeTitle').innerHTML = ic('store') + ' ' + escH(cur && cur.name && cur.name !== cur.slug ? cur.name : 'Tienda');
  loadCfg();
  loadCatalog();
  loadOrders();
  if (user.must_change_pin) $('pinModal').classList.add('open');
}

async function clientLogin(e) {
  e.preventDefault();
  $('lErr').textContent = '';
  try {
    const d = await api('/api/auth/client/login', { method: 'POST', body: { whatsapp: $('lWa').value, pin: $('lPin').value, portfolio_slug: $('lStore').value } });
    token = d.token; user = d.user; slug = d.portfolio.slug;
    localStorage.setItem('pk_token', token);
    localStorage.setItem('pk_user', JSON.stringify(user));
    localStorage.setItem('pk_slug', slug);
    showDashboard();
  } catch (e) { $('lErr').textContent = e.message; }
}

function logout() {
  fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }).catch(() => {});
  token = ''; user = null;
  ['pk_token', 'pk_user', 'pk_slug', 'pk_stores'].forEach(k => localStorage.removeItem(k));
  location.replace('/?login=client');
}

/* ---------- Selector de tiendas (clic en "Tu Live Shop") ---------- */
const escH = (t) => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function myStores() {
  const st = getStores();
  if (st.length) return st;
  return slug && token ? [{ slug, name: slug, token, user }] : [];
}
function openStorePicker() {
  const st = myStores();
  $('storesView').innerHTML = '<p style="color:var(--text-muted);margin-bottom:12px">Elige la tienda a la que quieres entrar:</p>' +
    st.map(s => `<button class="btn ${s.slug === slug ? 'btn-primary' : 'btn-ghost'}" style="width:100%;justify-content:center;margin-bottom:8px" data-click="switchStore" data-a1="${escH(s.slug)}">${ic('store')} ${escH(s.name)}${s.slug === slug ? ' (actual)' : ''}</button>`).join('') +
    '<button class="btn btn-ghost" style="width:100%;justify-content:center;margin-top:6px;border:1px dashed var(--border)" data-click="showNewStores">➕ Registrarme en una nueva tienda</button>';
  $('storesModal').classList.add('open');
}
async function showNewStores() {
  $('storesView').innerHTML = '<p style="color:var(--text-muted)">Cargando tiendas…</p>';
  try {
    const all = await api('/api/auth/client/portfolios');
    const mine = new Set(myStores().map(s => s.slug));
    const free = all.filter(p => !mine.has(p.slug));
    $('storesView').innerHTML = free.length
      ? '<p style="color:var(--text-muted);margin-bottom:10px">Marca las tiendas donde quieres comprar:</p><div style="text-align:left;max-height:260px;overflow:auto;margin-bottom:12px">' +
        free.map(p => `<label style="display:flex;gap:10px;align-items:center;padding:8px 4px"><input type="checkbox" class="nsChk" value="${escH(p.slug)}"> ${ic('store')} ${escH(p.name)}</label>`).join('') +
        '</div><div id="nsErr" style="color:var(--danger);font-size:13px;min-height:18px"></div><button class="btn btn-primary" style="width:100%;justify-content:center" data-click="addNewStores">Registrarme</button>' +
        '<button class="link-text" style="background:none;border:0;color:var(--brand);margin-top:10px;cursor:pointer" data-click="openStorePicker">← Volver</button>'
      : '<p style="color:var(--text-muted)">Ya estás inscrito en todas las tiendas disponibles. ✔</p><button class="link-text" style="background:none;border:0;color:var(--brand);margin-top:10px;cursor:pointer" data-click="openStorePicker">← Volver</button>';
  } catch (e) { $('storesView').innerHTML = '<p style="color:var(--danger)">' + escH(e.message) + '</p>'; }
}
async function addNewStores() {
  const picks = [...document.querySelectorAll('.nsChk:checked')].map(c => c.value);
  if (!picks.length) { $('nsErr').textContent = 'Selecciona al menos una tienda.'; return; }
  try {
    const r = await api('/api/auth/client/add-stores', { method: 'POST', body: { portfolios: picks } });
    const merged = myStores().slice();
    (r.added || []).forEach(n => { if (!merged.find(x => x.slug === n.slug)) merged.push(n); });
    localStorage.setItem('pk_stores', JSON.stringify(merged));
    toast && toast('✔ Te registraste en ' + (r.added || []).length + ' tienda(s)');
    openStorePicker();
    renderStoreSwitch();
  } catch (e) { $('nsErr').textContent = e.message; }
}

/* ---------- Varias tiendas ---------- */
function getStores() { try { return JSON.parse(localStorage.getItem('pk_stores') || '[]'); } catch (e) { return []; } }
function renderStoreSwitch() {
  const stores = getStores(), sel = $('storeSwitch');
  if (!sel || stores.length < 2) return;
  sel.innerHTML = stores.map(s => `<option value="${String(s.slug).replace(/"/g, '&quot;')}" ${s.slug === slug ? 'selected' : ''}>${String(s.name).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</option>`).join('');
  sel.style.display = '';
}
function switchStore(newSlug) {
  const s = getStores().find(x => x.slug === newSlug);
  if (!s) return;
  localStorage.setItem('pk_token', s.token);
  localStorage.setItem('pk_user', JSON.stringify(s.user));
  localStorage.setItem('pk_slug', s.slug);
  location.href = '/client.html?t=' + encodeURIComponent(s.slug);
}
// Tras cambiar el PIN, las tiendas que el servidor actualizó ya no piden cambiarlo otra vez
function markPinChanged(ids, tokens) {
  tokens = tokens || {};
  const stores = getStores();
  stores.forEach(s => {
    if (ids.includes(s.user.id)) s.user.must_change_pin = false;
    if (tokens[s.user.id]) s.token = tokens[s.user.id];   // el PIN nuevo cierra las sesiones anteriores: se guardan los tokens nuevos
  });
  localStorage.setItem('pk_stores', JSON.stringify(stores));
}

/* ---------- Tienda (catálogo) ---------- */
let PRODUCTS = [], KITS = [], CATS = [], ORDERS = [];
const ACTIVE = ['draft', 'pending_confirm', 'apartada'];
function setTab(t) {
  ['shop', 'orders'].forEach(k => {
    $('tab-' + k).style.display = k === t ? 'block' : 'none';
    $('tabBtn-' + k).classList.toggle('active', k === t);
  });
  if (t === 'orders') loadOrders();
}
async function loadCatalog() {
  $('catalog').innerHTML = '<p style="color:var(--text-muted)">Cargando productos…</p>';
  try {
    const [p, k, c] = await Promise.all([
      api('/api/products/portfolio/' + encodeURIComponent(slug)),
      api('/api/products/kits/' + encodeURIComponent(slug)),
      api('/api/products/categories/' + encodeURIComponent(slug)),
    ]);
    PRODUCTS = p; KITS = k; CATS = c;
    const sel = $('shopCat'), prev = sel.value;
    sel.innerHTML = '<option value="">Todas las categorías</option>' + CATS.map(x => `<option value="${escH(x.name)}">${escH(x.name)}</option>`).join('');
    sel.value = prev;
    renderCatalog();
  } catch (e) {
    $('catalog').innerHTML = '<p style="color:var(--danger)">No se pudo cargar la tienda: ' + escH(e.message) + '</p>';
  }
}
function renderCatalog() {
  const q = ($('shopSearch').value || '').toLowerCase().trim(), cat = $('shopCat').value, mode = $('shopSort').value;
  let list = PRODUCTS.filter(p => Number(p.available) > 0 && (!cat || (p.category || '') === cat) &&
    (!q || String(p.name).toLowerCase().includes(q) || String(p.code || '').toLowerCase().includes(q) || String(p.live_code || '').toLowerCase().includes(q)));
  const exact = q && list.filter(p => String(p.live_code || '').toLowerCase() === q);   // si escribe el código completo del live, ese producto va primero
  list.sort((a, b) => mode === 'priceAsc' ? Number(a.price) - Number(b.price) : mode === 'priceDesc' ? Number(b.price) - Number(a.price)
    : mode === 'avail' ? Number(b.available) - Number(a.available) : String(a.name).localeCompare(String(b.name), 'es'));
  if (exact && exact.length) list = exact.concat(list.filter(p => !exact.includes(p)));
  $('shopCount').textContent = list.length + ' producto(s) disponible(s)';
  $('catalog').innerHTML = list.length ? list.map(p => `<div class="pcard">
      ${p.image_url ? `<img src="${escH(p.image_url)}" alt="" loading="lazy">` : ''}
      ${p.live_code ? `<span class="lcode" title="Toca para buscar este código" data-click="searchCode" data-a1="${escH(p.live_code)}">${escH(p.live_code)}</span>` : ''}
      <div class="cat">${escH(p.category || 'Sin categoría')}</div>
      <div class="name">${escH(p.name)}</div>
      <div class="price">${money(p.price)}</div>
      <div class="stock ${Number(p.available) <= 2 ? 'low' : ''}">Disponibles: ${Number(p.available)}</div>
      <button class="btn btn-primary" data-click="addToBag" data-a1="product" data-a2="${escH(p.id)}">Agregar</button></div>`).join('')
    : '<p style="color:var(--text-muted)">No hay productos disponibles con esos filtros.</p>';
  const ks = KITS.filter(k => Number(k.available) > 0);
  $('kitsBox').style.display = ks.length ? 'block' : 'none';
  $('kits').innerHTML = ks.map(k => `<div class="pcard">
      <div class="cat">Kit</div><div class="name">${ic('gift')} ${escH(k.name)}</div>
      <div class="comp">${(k.components || []).map(c => Number(c.quantity) + '× ' + escH(c.product_name)).join(' · ')}</div>
      <div class="price">${money(k.price)}</div>
      <div class="stock ${Number(k.available) <= 2 ? 'low' : ''}">Disponibles: ${Number(k.available)}</div>
      <button class="btn btn-primary" data-click="addToBag" data-a1="kit" data-a2="${escH(k.id)}">Agregar</button></div>`).join('');
}
async function addToBag(kind, id, btn) {
  const body = kind === 'kit' ? { kit_id: id, quantity: 1 } : { product_id: id, quantity: 1 };
  if (btn) btn.disabled = true;
  try {
    let o = await api('/api/orders', { method: 'POST' });
    try { await api('/api/orders/' + o.id + '/items', { method: 'POST', body }); }
    catch (e) {
      if (!/no encontrada|ya no puede modificarse/i.test(e.message)) throw e;
      o = await api('/api/orders', { method: 'POST' });
      await api('/api/orders/' + o.id + '/items', { method: 'POST', body });
    }
    toast('✔ Agregado a tu bolsita');
  } catch (e) { toast('⚠ ' + e.message); }
  await Promise.all([loadCatalog(), loadOrders(true)]);   // refresca el stock real y la bolsita
}
async function removeFromBag(orderId, itemId) {
  try { await api('/api/orders/' + orderId + '/items/' + itemId, { method: 'DELETE' }); toast('Producto quitado'); }
  catch (e) { toast('⚠ ' + e.message); }
  await Promise.all([loadCatalog(), loadOrders(true)]);
}

async function confirmItems(orderId) {
  const ids = [...document.querySelectorAll('.cfmChk')].filter(c => c.checked && c.dataset.o === orderId).map(c => c.value);
  if (!ids.length) return toast('Marca al menos un producto para confirmar');
  try { await api('/api/orders/' + orderId + '/items/confirm', { method: 'POST', body: { item_ids: ids } }); toast('✔ Productos confirmados'); }
  catch (e) { toast('⚠ ' + e.message); }
  await loadOrders(true);
}

async function loadOrders(quiet) {
  try {
    const orders = await api('/api/orders/mine');
    ORDERS = orders || [];
    const cur = ORDERS.filter(o => ACTIVE.includes(o.status)).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))[0];
    const n = cur ? (cur.items || []).reduce((a, i) => a + Number(i.quantity), 0) : 0;
    $('bagCnt').textContent = n; $('bagCnt').style.display = n ? '' : 'none';
    renderBagBar(cur);
    if (!orders || !orders.length) {
      renderBagBar(null);
      $('ordersList').innerHTML = '<div class="empty"><div class="big">' + bagsIcon() + '</div>Aún no tienes pedidos.<br><button class="btn btn-primary" style="margin-top:16px" data-click="setTab" data-a1="shop">Ir a la tienda</button></div>';
      return;
    }
    $('ordersList').innerHTML = orders.map(o => {
      const postAbono = ['pending_confirm', 'apartada'].includes(o.status);
      const unc = postAbono ? (o.items || []).filter(i => i.confirmed === false) : [];
      const items = (o.items || []).map(i => {
        const isNew = postAbono && i.confirmed === false;
        const act = (o.status === 'draft' || isNew) ? `<button class="rm" title="Quitar" data-click="removeFromBag" data-a1="${escH(o.id)}" data-a2="${escH(i.id)}">✕</button>` : '';
        const chk = isNew ? `<label class="cfm"><input type="checkbox" class="cfmChk" data-o="${escH(o.id)}" value="${escH(i.id)}"> Confirmar</label>` : '';
        return `<tr${isNew ? ' style="background:rgba(245,158,11,.10)"' : ''}><td>${escH(i.product_name || i.kit_name || '—')}${isNew ? '<br><small style="color:var(--text-muted)">Nuevo · sin confirmar</small>' : ''}</td><td>${i.quantity}</td><td class="hm">${money(i.price)}</td><td>${money(i.price * i.quantity)}</td><td style="white-space:nowrap">${chk} ${act}</td></tr>`;
      }).join('');
      const cfmBar = unc.length ? `<div class="pay-warn" style="margin:10px 0">Marca los productos nuevos que quieres conservar y pulsa Confirmar. Al confirmarlos quedan bloqueados y ya no podrás quitarlos. Debes confirmarlos o quitarlos antes de abonar.<br><button class="btn btn-primary" style="margin-top:8px" data-click="confirmItems" data-a1="${escH(o.id)}">Confirmar seleccionados</button></div>` : '';
      return `<div class="bolsita">
        <div class="bolsita-header">
          <span><span class="bolsita-num">${escH(o.order_number)}</span><span class="bolsita-date">${fmtDMY(o.created_at)}</span></span>
          <span class="badge ${STATUS_CLASS[o.status] || 'badge-muted'}">${STATUS[o.status] || o.status}</span>
        </div>
        <table><thead><tr><th>Producto</th><th>Cant.</th><th class="hm">Precio</th><th>Total</th><th></th></tr></thead><tbody>${items || '<tr><td colspan="5" style="text-align:center;color:var(--text-muted)">Sin productos</td></tr>'}</tbody></table>
        ${cfmBar}
        <div class="totals">
          ${Number(o.discount) > 0 ? `<span>Descuento: − ${money(o.discount)}</span>` : ''}<span>Total: ${money(o.total)}</span>
          <span>Abonado: ${money(o.paid)}</span>
          <span class="saldo">Saldo: ${money(o.balance)}</span>
        </div>
        ${orderActions(o)}
      </div>`;
    }).join('');
  } catch (e) {
    if (!quiet) $('ordersList').innerHTML = '<div class="empty">No se pudieron cargar tus bolsitas.</div>';
  }
}

/* ---------- Reportar pago: Bre-B + WhatsApp ---------- */
let PAY = null;
function closePay() { $('payModal').classList.remove('open'); PAY = null; loadOrders(true); }
async function copyKey() {
  const k = PAY && PAY.cfg && PAY.cfg.wallet && PAY.cfg.wallet.value; if (!k) return;
  try { await navigator.clipboard.writeText(k); toast('✔ Copiado'); }
  catch (_) { const r = document.createRange(); r.selectNodeContents($('payKey')); const s = getSelection(); s.removeAllRanges(); s.addRange(r); toast('Selecciona y copia el dato'); }
}
function payFull() { $('payAmt').value = Number(PAY.o.balance).toLocaleString('es-CO'); }
function payAmtFmt(el) { const d = el.value.replace(/\D/g, ''); el.value = d ? Number(d).toLocaleString('es-CO') : ''; }

async function openPay(orderId) {
  const o = ORDERS.find(x => x.id === orderId); if (!o) return;
  PAY = { o, cfg: null };
  if (o.status === 'pending_confirm') return openResend(o);
  $('payBody').innerHTML = '<h3>' + ic('banknote') + ' Reportar pago</h3><p style="color:var(--text-muted)">Cargando datos de la tienda…</p>';
  $('payModal').classList.add('open');
  try { PAY.cfg = await api('/api/products/config/' + encodeURIComponent(slug)); }
  catch (e) { $('payBody').innerHTML = `<h3>${ic('banknote')} Reportar pago</h3><div class="pay-warn">⚠ ${escH(e.message)}</div><div class="modal-actions"><button class="btn btn-ghost" data-click="closePay">Cerrar</button></div>`; return; }
  renderPay();
}
function renderPay() {
  const { o, cfg } = PAY;
  const wl = cfg.wallet, key = String((wl && wl.value) || '').trim(), wa = String(cfg.whatsapp_number || '').replace(/\D/g, '');
  const warn = (!key ? '<div class="pay-warn">⚠ La tienda aún no configuró su medio de pago. Escríbele por otro medio.</div>' : '') +
               (!wa ? '<div class="pay-warn">⚠ La tienda aún no configuró su WhatsApp.</div>' : '');
  $('payBody').innerHTML = `
    <h3>${ic('banknote')} Reportar pago · ${escH(o.order_number)}</h3>
    <div class="pay-sum"><div>Total<b>${money(o.total)}</b></div><div>Abonado<b>${money(o.paid)}</b></div><div class="saldo">Saldo<b>${money(o.balance)}</b></div></div>
    ${warn}
    <div class="pay-step"><span class="n">1</span><div style="flex:1;min-width:0">Transfiere por <b>${escH(wl ? wl.name : 'billetera')}</b> a <b>${escH(cfg.name || 'la tienda')}</b>:
      ${wl ? `<div class="wcard" style="margin-top:6px">${Wallets.logo(wl.provider, wl.name, 52)}<div class="wtxt" style="flex:1"><div class="wname">${escH(wl.name)}</div><div class="wval" id="payKey">${escH(key)}</div></div><button type="button" class="pay-copy" data-click="copyKey">Copiar</button></div>` : '<div class="pay-key"><code id="payKey">—</code></div>'}</div></div>
    <div class="pay-step"><span class="n">2</span><div style="flex:1;min-width:0">Escribe el monto que transferiste:
      <div class="pay-amt"><input id="payAmt" inputmode="numeric" autocomplete="off" placeholder="$ 0" value="${Number(o.balance).toLocaleString('es-CO')}" data-input="payAmtFmt"><button type="button" data-click="payFull">Saldo completo</button></div></div></div>
    <div class="pay-step"><span class="n">3</span><div>Toca <b>Reportar por WhatsApp</b>, envía el mensaje y <b>adjunta la captura del comprobante</b> en el chat. La tienda lo revisará y aprobará tu pago.</div></div>
    <div class="pay-err" id="payErr"></div>
    <div class="modal-actions">
      <button type="button" class="btn btn-ghost" data-click="closePay">Cancelar</button>
      <button type="button" class="btn btn-wa" id="payGo" data-click="submitPay" ${wa ? '' : 'disabled'}>Reportar por WhatsApp</button>
    </div>`;
}
async function submitPay() {
  const amount = Number(String($('payAmt').value).replace(/\D/g, '')) || 0;
  if (amount <= 0) { $('payErr').textContent = 'Escribe el monto que transferiste'; return; }
  const btn = $('payGo'); btn.disabled = true; $('payErr').textContent = '';
  try {
    const r = await api('/api/orders/' + PAY.o.id + '/separar', { method: 'POST', body: { amount } });
    if (!r.whatsapp_link) throw new Error('La tienda no tiene WhatsApp configurado');
    const w = window.open(r.whatsapp_link, '_blank');   // puede bloquearse tras el await: por eso el enlace queda visible abajo
    $('payBody').innerHTML = `<div class="pay-done"><div class="big ok">${ic('circle-check')}</div>
      <h3>Reporte registrado</h3>
      <p style="color:var(--text-muted);font-size:14px;line-height:1.5">Reportaste <b style="color:var(--text)">${money(amount)}</b>. Falta un paso: <b style="color:var(--text)">envía el mensaje por WhatsApp y adjunta la captura del comprobante</b>. Sin el soporte la tienda no puede aprobarlo.</p>
      <div class="modal-actions" style="flex-direction:column">
        <a class="btn btn-wa" href="${escH(r.whatsapp_link)}" target="_blank" rel="noopener">${w ? 'Abrir WhatsApp de nuevo' : 'Abrir WhatsApp'}</a>
        <button type="button" class="btn btn-ghost" data-click="closePay">Listo</button>
      </div></div>`;
    loadOrders(true);
  } catch (e) {
    btn.disabled = false; $('payErr').textContent = e.message;
  }
}

/* ---------- Etiqueta configurable, fechas, barra de bolsita y acciones por pedido ---------- */
let CFG = null;
// Fecha y hora del servidor (timestamp) → dd-mm-aaaa en la hora local del cliente
const fmtDMY = (v) => { const d = new Date(v); return isNaN(d) ? '' : [String(d.getDate()).padStart(2, '0'), String(d.getMonth() + 1).padStart(2, '0'), d.getFullYear()].join('-'); };
const bagsLabel = () => (CFG && CFG.bags_label) || 'Mis bolsitas';
const bagsIcon = () => (CFG && typeof CFG.bags_icon === 'string') ? CFG.bags_icon : '🛍️';
function applyBagsLabel() {
  const t = $('bagsLabelTxt'); if (t) t.textContent = bagsLabel();
  const i = $('bagsIconTxt'); if (i) { i.textContent = bagsIcon(); i.style.display = bagsIcon() ? '' : 'none'; }
}
async function loadCfg() {
  try { CFG = await api('/api/products/config/' + encodeURIComponent(slug)); applyBagsLabel(); applyStoreTheme(); } catch (_) { /* usa la etiqueta por defecto */ }
}
// Colores de la tienda (sección Diseño del administrador); sin configurar = Opción A
function applyStoreTheme() {
  try {
    const th = TLSTheme.sanitize(CFG && CFG.theme);
    if (th) TLSTheme.apply(th, CFG.ui_style); else TLSTheme.reset(CFG.ui_style);
    TLSTheme.cacheSet(slug, th, CFG.ui_style);
  } catch (_) {}
}
try { TLSTheme.applyCached(slug); } catch (_) {}

function renderBagBar(cur) {
  const b = $('bagBar'); if (!b) return;
  if (!cur || !(Number(cur.total) > 0)) { b.style.display = 'none'; return; }
  const n = (cur.items || []).reduce((a, i) => a + Number(i.quantity), 0);
  const pending = cur.status === 'pending_confirm';
  const canPay = !pending && ['draft', 'apartada'].includes(cur.status) && Number(cur.balance) > 0;
  b.innerHTML = `<div class="info">${bagsIcon() ? bagsIcon() + ' ' : ''}<b>${escH(cur.order_number)}</b> · ${n} producto${n === 1 ? '' : 's'} · Saldo <span class="saldo">${money(cur.balance)}</span>${pending ? ' · <span style="color:var(--warn);font-weight:700">' + ic('clock') + ' pago en revisión</span>' : ''}</div>` +
    (pending ? `<button class="btn btn-wa btn-sm" data-click="openPay" data-a1="${escH(cur.id)}">${ic('paperclip')} Reenviar comprobante</button>`
      : canPay ? `<button class="btn btn-wa btn-sm" data-click="openPay" data-a1="${escH(cur.id)}">${ic('banknote')} Reportar pago</button>` : '') +
    `<button class="btn btn-ghost btn-sm" data-click="setTab" data-a1="orders">Ver ${escH(bagsLabel().toLowerCase())}</button>`;
  b.style.display = 'flex';
}

function orderActions(o) {
  const total = Number(o.total), bal = Number(o.balance);
  const id = escH(o.id);
  const pending = o.status === 'pending_confirm';
  const canReport = pending || (['draft', 'apartada'].includes(o.status) && total > 0 && bal > 0);
  const closed = ['canceled', 'expired'].includes(o.status);
  const sent = ['shipped', 'delivered'].includes(o.status);
  const canShip = !closed && !sent && total > 0 && bal <= 0;
  const shipTitle = sent ? 'Esta bolsita ya fue enviada' : closed ? 'Bolsita cerrada' : canShip ? 'Pedir el envío por WhatsApp' : 'Disponible cuando la bolsita esté totalmente pagada';
  const reportTitle = canReport ? (pending ? 'Reenviar el comprobante a la tienda' : 'Reportar un pago') : 'Sin saldo pendiente';
  return `<div class="bolsita-actions">
    ${pending ? '<span class="review">' + ic('clock') + ' Tu pago está en revisión</span>' : ''}
    <button class="btn btn-wa btn-sm" ${canReport ? '' : 'disabled'} title="${reportTitle}" data-click="openPay" data-a1="${escH(id)}">${pending ? ic('paperclip') + ' Reenviar comprobante' : ic('banknote') + ' Reportar pago'}</button>
    <button class="btn btn-ghost btn-sm" ${total > 0 ? '' : 'disabled'} data-click="clientInvoice" data-a1="${escH(id)}">${ic('receipt')} Generar factura</button>
    <button class="btn btn-ghost btn-sm" ${canShip ? '' : 'disabled'} title="${shipTitle}" data-click="waAction" data-a1="${escH(id)}" data-a2="shipping">${sent ? ic('circle-check') + ' Enviada' : ic('package') + ' Solicitar envío'}</button>
    <button class="btn btn-ghost btn-sm" data-click="waAction" data-a1="${escH(id)}" data-a2="help">${ic('message-square')} Ayuda</button>
  </div>`;
}

// Abre el chat de WhatsApp de la tienda (se abre la pestaña al instante para que el navegador no la bloquee)
async function waAction(orderId, kind, btn) {
  const w = window.open('', '_blank');
  if (btn) btn.disabled = true;
  try {
    const r = await api('/api/orders/' + encodeURIComponent(orderId) + '/wa/' + kind);
    if (w) w.location.href = r.whatsapp_link; else location.href = r.whatsapp_link;
  } catch (e) { if (w) w.close(); toast('⚠ ' + e.message); }
  finally { if (btn) btn.disabled = false; }
}

// Pago ya reportado: vuelve a abrir WhatsApp con el mismo mensaje para enviar el comprobante
async function openResend(o) {
  $('payBody').innerHTML = '<h3>' + ic('paperclip') + ' Reenviar comprobante</h3><p style="color:var(--text-muted)">Cargando…</p>';
  $('payModal').classList.add('open');
  try {
    const r = await api('/api/orders/' + encodeURIComponent(o.id) + '/report-link');
    $('payBody').innerHTML = `<div class="pay-done"><div class="big">${ic('clock')}</div>
      <h3>Pago en revisión · ${escH(o.order_number)}</h3>
      <p style="color:var(--text-muted);font-size:14px;line-height:1.5">Reportaste <b style="color:var(--text)">${money(r.amount)}</b>. La tienda lo aprobará cuando reciba tu <b style="color:var(--text)">comprobante por WhatsApp</b>. Si aún no lo enviaste, hazlo ahora.</p>
      <div class="modal-actions" style="flex-direction:column">
        <a class="btn btn-wa" href="${escH(r.whatsapp_link)}" target="_blank" rel="noopener">Abrir WhatsApp</a>
        <button type="button" class="btn btn-ghost" data-click="closePay">Cerrar</button>
      </div></div>`;
  } catch (e) {
    $('payBody').innerHTML = `<h3>${ic('paperclip')} Reenviar comprobante</h3><div class="pay-warn">⚠ ${escH(e.message)}</div><div class="modal-actions"><button class="btn btn-ghost" data-click="closePay">Cerrar</button></div>`;
  }
}

/* ---------- Mis datos ---------- */
async function openProfile() {
  $('pfErr').textContent = ''; $('profileModal').classList.add('open');
  try {
    const me = await api('/api/auth/client/me');
    $('pfName').value = me.name || ''; $('pfWa').value = me.whatsapp || '';
    $('pfEmail').value = me.email || ''; $('pfCity').value = me.city || ''; $('pfAddr').value = me.address || '';
  } catch (e) { $('pfErr').textContent = e.message; }
}
function closeProfile() { $('profileModal').classList.remove('open'); }
async function saveProfile() {
  const btn = $('pfSave'); btn.disabled = true; $('pfErr').textContent = '';
  try {
    const r = await api('/api/auth/client/me', { method: 'PUT', body: { name: $('pfName').value, email: $('pfEmail').value, city: $('pfCity').value, address: $('pfAddr').value } });
    user = { ...user, ...r.user };
    localStorage.setItem('pk_user', JSON.stringify(user));
    const stores = getStores();
    stores.forEach(st => { st.user = { ...st.user, name: r.user.name, email: r.user.email, city: r.user.city, address: r.user.address }; });
    if (stores.length) localStorage.setItem('pk_stores', JSON.stringify(stores));
    $('userName').innerHTML = ic('user') + '<span class="uname">' + escH(user.name) + '</span>'; $('welcomeName').textContent = user.name;
    closeProfile(); toast('✔ Datos actualizados en ' + r.stores_updated + ' tienda' + (r.stores_updated === 1 ? '' : 's'));
  } catch (e) { $('pfErr').textContent = e.message; }
  finally { btn.disabled = false; }
}

document.addEventListener('visibilitychange', () => { if (!document.hidden && token && typeof loadOrders === 'function') loadOrders(true); });

async function changePin(e) {
  e.preventDefault();
  const a = $('newPin').value, b = $('newPin2').value;
  if (!/^\d{6,8}$/.test(a)) { $('pinErr').textContent = 'El PIN debe tener de 6 a 8 dígitos (solo números)'; return; }
  if (a !== b) { $('pinErr').textContent = 'Los PIN no coinciden'; return; }
  try {
    const r = await api('/api/auth/client/change-pin', { method: 'POST', body: { new_pin: a } });
    markPinChanged(r.updated || [], r.tokens);
    if (r.token) { token = r.token; localStorage.setItem('pk_token', token); }
    $('pinModal').classList.remove('open');
    toast('✔ PIN actualizado');
    user.must_change_pin = false;
    localStorage.setItem('pk_user', JSON.stringify(user));
  } catch (e) { $('pinErr').textContent = e.message; }
}

function toggleTheme() {
  const html = document.documentElement;
  const current = html.getAttribute('data-theme');
  const next = current === 'dark' ? 'light' : 'dark';
  html.setAttribute('data-theme', next);
  localStorage.setItem('theme', next);
  $('themeBtn').innerHTML = ic(next === 'dark' ? 'moon' : 'sun');
}

init();

/* ═══════════ Acciones de la página (sin código JavaScript dentro del HTML) ═══════════
   Los elementos declaran qué hacen con data-click / data-change / data-input / data-submit y sus datos en
   data-a1, data-a2. Un solo manejador por tipo de evento los atiende. Así la política de seguridad del navegador
   puede prohibir el código en línea: si algún día se colara HTML malicioso, el navegador no lo ejecutaría.
   Solo se ejecutan las acciones de esta lista (nunca un nombre arbitrario). */
const ACTIONS = {
  openStorePickerLink: (el, e) => { e.preventDefault(); openStorePicker(); },
  openStorePicker: () => openStorePicker(),
  toggleTheme: () => toggleTheme(),
  switchStoreSelect: (el) => switchStore(el.value),
  switchStore: (el) => switchStore(el.dataset.a1),
  openProfile: () => openProfile(),
  logout: () => logout(),
  clientLogin: (el, e) => clientLogin(e),
  setTab: (el) => setTab(el.dataset.a1),
  renderCatalog: () => renderCatalog(),
  backdropProfile: (el, e) => { if (e.target === el) closeProfile(); },
  closeProfile: () => closeProfile(),
  saveProfile: () => saveProfile(),
  closeStores: () => $('storesModal').classList.remove('open'),
  backdropPay: (el, e) => { if (e.target === el) closePay(); },
  changePin: (el, e) => changePin(e),
  showNewStores: () => showNewStores(),
  addNewStores: () => addNewStores(),
  searchCode: (el) => { $('shopSearch').value = el.dataset.a1; renderCatalog(); },
  addToBag: (el) => addToBag(el.dataset.a1, el.dataset.a2, el),
  removeFromBag: (el) => removeFromBag(el.dataset.a1, el.dataset.a2),
  confirmItems: (el) => confirmItems(el.dataset.a1),
  closePay: () => closePay(),
  copyKey: () => copyKey(),
  payAmtFmt: (el) => payAmtFmt(el),
  payFull: () => payFull(),
  submitPay: () => submitPay(),
  openPay: (el) => openPay(el.dataset.a1),
  clientInvoice: (el) => clientInvoice(el.dataset.a1, el),
  waAction: (el) => waAction(el.dataset.a1, el.dataset.a2, el),
};
['click', 'change', 'input', 'submit'].forEach((type) => {
  document.addEventListener(type, (e) => {
    const el = e.target.closest && e.target.closest('[data-' + type + ']');
    if (!el) return;
    const fn = ACTIONS[el.dataset[type]];
    if (fn) fn(el, e);
    else console.error('Acción desconocida:', el.dataset[type]);
  });
});
