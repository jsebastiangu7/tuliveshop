/** Ícono SVG (public/icons.svg, Lucide). Uso: ic('store') + ' Tienda' */
const ic = (n) => '<svg class="ic" aria-hidden="true"><use href="/icons.svg?v=2#' + n + '"/></svg>';
// Toggle de tema
function toggleTheme() {
  const html = document.documentElement;
  const current = html.getAttribute('data-theme');
  const next = current === 'dark' ? 'light' : 'dark';
  html.setAttribute('data-theme', next);
  localStorage.setItem('theme', next);
  document.getElementById('themeBtn').innerHTML = ic(next === 'dark' ? 'moon' : 'sun');
}
(function() {
  const saved = localStorage.getItem('theme');
  const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = saved || (prefersDark ? 'dark' : 'light');
  document.documentElement.setAttribute('data-theme', theme);
  document.getElementById('themeBtn').innerHTML = ic(theme === 'dark' ? 'moon' : 'sun');
})();

// Gestión de Modales
function closeAllModals() {
  document.querySelectorAll('.modal-overlay').forEach(m => m.classList.remove('open'));
  document.querySelectorAll('.form-error').forEach(e => { e.textContent = ''; e.className = 'form-error'; });
}

function openAuthModal(type) {
  closeAllModals();
  if (type === 'client') switchAuthView('client-login');
  else if (type === 'store') switchAuthView('store-login');
  else document.getElementById('mainAuthModal').classList.add('open');
}

function switchAuthView(viewId) {
  closeAllModals();
  const modalMap = {
    'client-login': 'clientLoginModal',
    'client-reg-step1': 'clientRegStep1Modal',
    'client-reg-step2': 'clientRegStep2Modal',
    'client-forgot-pin': 'clientForgotPinModal',
    'store-login': 'storeLoginModal',
    'store-forgot-pass': 'storeForgotPassModal'
  };
  if (modalMap[viewId]) {
    document.getElementById(modalMap[viewId]).classList.add('open');
    if (viewId === 'client-reg-step2') loadAvailableStores();
  }
}

// --- LÓGICA CLIENTE ---
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));

// Guarda la sesión (una por tienda donde el cliente tiene cuenta) y entra a su área
function saveClientSession(data, chosen) {
  const stores = (data.stores && data.stores.length)
    ? data.stores
    : [{ slug: data.portfolio.slug, name: data.portfolio.name, token: data.token, user: data.user }];
  const cur = chosen || stores[0];
  localStorage.setItem('pk_stores', JSON.stringify(stores));
  localStorage.setItem('pk_token', cur.token);
  localStorage.setItem('pk_user', JSON.stringify(cur.user));
  localStorage.setItem('pk_slug', cur.slug);
  closeAllModals();
  window.location.href = '/client.html';
}

function showStorePicker(data) {
  window.__loginData = data;
  closeAllModals();
  document.getElementById('storePickList').innerHTML = data.stores.map((s, i) =>
    `<button class="btn btn-outline" style="padding:14px;font-size:15px" data-click="pickStore" data-a1="${i}">${ic('store')} ${esc(s.name)}</button>`).join('');
  document.getElementById('clientStorePickModal').classList.add('open');
}

async function handleClientLogin(e) {
  e.preventDefault();
  const err = document.getElementById('cliLoginErr');
  err.className = 'form-error';
  err.textContent = 'Verificando...';
  try {
    const res = await fetch('/api/auth/client/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        whatsapp: document.getElementById('cliWa').value,
        pin: document.getElementById('cliPin').value
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Error al ingresar');
    if (data.stores && data.stores.length > 1) { showStorePicker(data); return; }
    saveClientSession(data);
  } catch (e) {
    err.textContent = e.message;
  }
}

let regDataTemp = {};
async function handleClientRegStep1(e) {
  e.preventDefault();
  const err = document.getElementById('regStep1Err');
  const pin = document.getElementById('regPin').value.trim();
  const pin2 = document.getElementById('regPin2').value.trim();
  if (!/^\d{6,8}$/.test(pin)) { err.textContent = 'El PIN debe tener de 6 a 8 dígitos (solo números).'; return; }
  if (pin !== pin2) { err.textContent = 'Los PIN no coinciden.'; return; }
  regDataTemp = {
    name: document.getElementById('regName').value.trim(),
    whatsapp: document.getElementById('regWa').value.trim(),
    email: document.getElementById('regEmail').value.trim(),
    city: document.getElementById('regCity').value.trim(),
    address: document.getElementById('regAddress').value.trim(),
    pin
  };
  switchAuthView('client-reg-step2'); // carga las tiendas
}

async function loadAvailableStores() {
  const list = document.getElementById('storeSelectionList');
  list.innerHTML = '<p style="text-align:center; color:var(--text-muted); padding:10px;">Cargando tiendas...</p>';
  try {
    const res = await fetch('/api/auth/client/portfolios');
    const data = await res.json();
    const stores = res.ok && Array.isArray(data) ? data : [];
    if (stores.length === 0) {
      list.innerHTML = '<p style="text-align:center; color:var(--danger); padding:10px;">No hay tiendas disponibles.</p>';
      return;
    }
    const pre = new URLSearchParams(location.search).get('t'); // si llegó por el enlace de una tienda, viene marcada
    list.innerHTML = stores.map(s => `
      <label class="store-checkbox-label">
        <input type="checkbox" name="store" value="${esc(s.slug)}" ${s.slug === pre ? 'checked' : ''}>
        <span>${ic('store')} ${esc(s.name)}</span>
      </label>
    `).join('');
  } catch (e) {
    list.innerHTML = '<p style="text-align:center; color:var(--danger); padding:10px;">Error al cargar tiendas.</p>';
  }
}

async function handleClientRegStep2(e) {
  e.preventDefault();
  const err = document.getElementById('regStep2Err');
  const selectedStores = Array.from(document.querySelectorAll('input[name="store"]:checked')).map(cb => cb.value);
  if (selectedStores.length === 0) {
    err.textContent = 'Debes seleccionar al menos una tienda.';
    return;
  }
  err.textContent = 'Creando cuenta...';
  try {
    const res = await fetch('/api/auth/client/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...regDataTemp, portfolios: selectedStores })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Error al registrarse');
    regDataTemp = {};
    saveClientSession(data); // entra a la primera tienda elegida
  } catch (e) {
    err.textContent = e.message;
  }
}

async function handleClientForgotPin(e) {
  e.preventDefault();
  const err = document.getElementById('recPinErr');
  err.textContent = 'Enviando...';
  try {
    const res = await fetch('/api/auth/client/forgot-pin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        whatsapp: document.getElementById('recWa').value,
        email: document.getElementById('recEmail').value
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'No se pudo enviar el PIN.');
    err.className = 'form-error success';
    err.textContent = '✔ Si los datos coinciden, recibirás un enlace para crear tu nuevo PIN (vence en 30 minutos; revisa el spam).';
  } catch (e) {
    err.className = 'form-error';
    err.textContent = e.message;
  }
}

// --- LÓGICA TIENDA (ADMIN) ---
async function handleStoreLogin(e) {
  e.preventDefault();
  const err = document.getElementById('storeLoginErr');
  err.textContent = 'Verificando...';
  try {
    const res = await fetch('/api/auth/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: document.getElementById('storeEmail').value,
        password: document.getElementById('storePass').value
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Credenciales inválidas');
    
    localStorage.setItem('token', data.token);
    localStorage.setItem('user', JSON.stringify(data.user));
    if (data.portfolio) localStorage.setItem('portfolio', JSON.stringify(data.portfolio));
    
    closeAllModals();
    window.location.href = '/admin.html';
  } catch (e) {
    err.textContent = e.message;
  }
}

async function handleStoreForgotPass(e) {
  e.preventDefault();
  const err = document.getElementById('storeRecErr');
  err.textContent = 'Enviando...';
  try {
    const res = await fetch('/api/auth/admin/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: document.getElementById('storeRecEmail').value
      })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'No se pudo procesar la solicitud.');
    err.className = 'form-error success';
    err.textContent = '✔ Si el correo está registrado, recibirás un enlace para crear tu nueva contraseña (vence en 30 minutos; revisa el spam).';
  } catch (e) {
    err.className = 'form-error';
    err.textContent = e.message;
  }
}

if (new URLSearchParams(location.search).get('login') === 'client') openAuthModal('client');

// Lista blanca de acciones que el HTML puede invocar (data-click / data-submit). Ver actions.js.
registerActions({
  toggleTheme: () => toggleTheme(),
  openAuthModal: () => openAuthModal(),
  closeAllModals: () => closeAllModals(),
  switchAuthView: (el) => switchAuthView(el.dataset.a1),
  pickStore: (el) => saveClientSession(window.__loginData, window.__loginData.stores[Number(el.dataset.a1)]),
  handleClientLogin: (el, e) => handleClientLogin(e),
  handleClientRegStep1: (el, e) => handleClientRegStep1(e),
  handleClientRegStep2: (el, e) => handleClientRegStep2(e),
  handleClientForgotPin: (el, e) => handleClientForgotPin(e),
  handleStoreLogin: (el, e) => handleStoreLogin(e),
  handleStoreForgotPass: (el, e) => handleStoreForgotPass(e),
});
