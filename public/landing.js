    // 1. Control de Tema Claro (Predeterminado) / Oscuro
    function toggleTheme() {
      const htmlEl = document.documentElement;
      const isDark = htmlEl.classList.toggle('dark');
      try {
        localStorage.setItem('tuliveshop-theme', isDark ? 'dark' : 'light');
      } catch (e) {}
    }

    (function initTheme() {
      try {
        const saved = localStorage.getItem('tuliveshop-theme');
        if (saved === 'dark') {
          document.documentElement.classList.add('dark');
        } else {
          document.documentElement.classList.remove('dark');
        }
      } catch (e) {
        document.documentElement.classList.remove('dark');
      }
    })();

    // 2. Menú Hamburguesa Móvil
    function toggleMobileMenu() {
      const menu = document.getElementById('mobileMenu');
      const btn = document.getElementById('mobileMenuBtn');
      const hamburger = document.getElementById('hamburgerIcon');
      const closeIcon = document.getElementById('closeMenuIcon');
      const isHidden = menu.classList.toggle('hidden');

      btn.setAttribute('aria-expanded', String(!isHidden));
      hamburger.classList.toggle('hidden', !isHidden);
      closeIcon.classList.toggle('hidden', isHidden);
    }

    function closeMobileMenu() {
      const menu = document.getElementById('mobileMenu');
      const btn = document.getElementById('mobileMenuBtn');
      const hamburger = document.getElementById('hamburgerIcon');
      const closeIcon = document.getElementById('closeMenuIcon');

      menu.classList.add('hidden');
      btn.setAttribute('aria-expanded', 'false');
      hamburger.classList.remove('hidden');
      closeIcon.classList.add('hidden');
    }

    // 3. Simulador Interactivo: El cliente agrega productos mientras ve el live
    let demoCart = [
      { name: 'Blusa Satinada Azul Rey', price: 85000, qty: 1 }
    ];
    let demoStocks = {
      stockProd1: 4,
      stockProd2: 3
    };
    let demoPaymentState = 'Abonado';

    function highlightDemoPanel() {
      const card = document.getElementById('demoPanelCard');
      if (!card) return;
      card.classList.add('ring-4', 'ring-[#1D4ED8]/30');
      setTimeout(() => {
        card.classList.remove('ring-4', 'ring-[#1D4ED8]/30');
      }, 1200);
    }

    function clientAddProductToLiveOrder(productName, price, stockKey) {
      if (demoStocks[stockKey] <= 0) return;

      demoStocks[stockKey] -= 1;
      document.getElementById(stockKey).textContent = demoStocks[stockKey];

      const existing = demoCart.find(item => item.name === productName);
      if (existing) {
        existing.qty += 1;
      } else {
        demoCart.push({ name: productName, price: price, qty: 1 });
      }

      renderDemoInvoice();
    }

    function toggleDemoPaymentState(state) {
      demoPaymentState = state;
      const btnAbonado = document.getElementById('btnStateAbonado');
      const btnPagado = document.getElementById('btnStatePagado');

      if (state === 'Abonado') {
        btnAbonado.className = 'px-2.5 py-1 rounded-lg font-display text-[11px] font-bold bg-sky-500/15 text-[#0284C7] dark:text-[#38BDF8] border border-sky-400/40';
        btnPagado.className = 'px-2.5 py-1 rounded-lg font-display text-[11px] font-bold bg-slate-200/70 dark:bg-slate-700 text-slate-600 dark:text-slate-300';
      } else {
        btnPagado.className = 'px-2.5 py-1 rounded-lg font-display text-[11px] font-bold bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border border-emerald-400/40';
        btnAbonado.className = 'px-2.5 py-1 rounded-lg font-display text-[11px] font-bold bg-slate-200/70 dark:bg-slate-700 text-slate-600 dark:text-slate-300';
      }

      renderDemoInvoice();
    }

    function resetDemoInvoice() {
      demoCart = [{ name: 'Blusa Satinada Azul Rey', price: 85000, qty: 1 }];
      demoStocks = { stockProd1: 4, stockProd2: 3 };
      document.getElementById('stockProd1').textContent = '4';
      document.getElementById('stockProd2').textContent = '3';
      toggleDemoPaymentState('Abonado');
    }

    function renderDemoInvoice() {
      const listEl = document.getElementById('demoInvoiceItemsList');
      const countEl = document.getElementById('demoItemsCount');
      let totalAmount = 0;
      let totalUnits = 0;

      listEl.innerHTML = '';
      demoCart.forEach(item => {
        const lineTotal = item.price * item.qty;
        totalAmount += lineTotal;
        totalUnits += item.qty;

        const li = document.createElement('li');
        li.className = 'flex justify-between items-center py-1 px-2.5 rounded-lg bg-white/80 dark:bg-slate-950/50 text-slate-700 dark:text-slate-200';
        li.innerHTML = `
          <span class="font-semibold">${item.qty}x ${item.name}</span>
          <span class="font-display font-bold">$${lineTotal.toLocaleString('es-CO')}</span>
        `;
        listEl.appendChild(li);
      });

      countEl.textContent = totalUnits;

      const paidAmount = demoPaymentState === 'Pagado' ? totalAmount : Math.min(40000, totalAmount);
      const balanceAmount = totalAmount - paidAmount;

      document.getElementById('invTotal').textContent = '$' + totalAmount.toLocaleString('es-CO');
      document.getElementById('invPaid').textContent = '$' + paidAmount.toLocaleString('es-CO');
      document.getElementById('invBalance').textContent = '$' + balanceAmount.toLocaleString('es-CO');
    }

    // 4. Acordeón de Preguntas Frecuentes
    function toggleFaq(button) {
      const content = button.nextElementSibling;
      const icon = button.querySelector('.faq-icon');
      const isExpanded = button.getAttribute('aria-expanded') === 'true';

      button.setAttribute('aria-expanded', String(!isExpanded));
      content.classList.toggle('hidden', isExpanded);
      icon.classList.toggle('rotate-45', !isExpanded);
    }

    // 5. Control del Modal de Login ("¿Cómo deseas ingresar?")
    // En tuliveshop.com (marketing) el acceso vive en app.tuliveshop.com; en la app se abre el modal directamente.
    const APP_URL = ['tuliveshop.com', 'www.tuliveshop.com'].includes(location.hostname) ? 'https://app.tuliveshop.com' : '';
    function openLoginModal(initialView = 'selector') {
      if (APP_URL) { location.href = APP_URL + '/?login=' + encodeURIComponent(initialView); return; }
      const modal = document.getElementById('loginModal');
      modal.classList.remove('hidden');
      modal.classList.add('flex');
      document.body.style.overflow = 'hidden';
      clearModalFeedback();
      switchLoginView(initialView);
    }

    function closeLoginModal() {
      const modal = document.getElementById('loginModal');
      modal.classList.add('hidden');
      modal.classList.remove('flex');
      document.body.style.overflow = '';
      clearModalFeedback();
    }

    function switchLoginView(viewName) {
      clearModalFeedback();
      const views = document.querySelectorAll('.login-view');
      views.forEach((v) => v.classList.add('hidden'));

      const target = document.getElementById('view-' + viewName);
      if (target) {
        target.classList.remove('hidden');
      }
    }

    function showModalFeedback(message, type = 'info') {
      const box = document.getElementById('modalFeedback');
      box.classList.remove('hidden');
      const base = 'mb-4 p-3.5 rounded-2xl text-xs sm:text-sm font-semibold ';
      box.className = base + (type === 'success'
        ? 'bg-emerald-500/15 border border-emerald-500/30 text-emerald-700 dark:text-emerald-300'
        : type === 'error'
          ? 'bg-red-500/10 border border-red-500/30 text-red-700 dark:text-red-300'
          : 'bg-blue-500/15 border border-blue-500/30 text-[#1D4ED8] dark:text-[#38BDF8]');
      box.textContent = message;
    }

    function clearModalFeedback() {
      const box = document.getElementById('modalFeedback');
      box.classList.add('hidden');
      box.textContent = '';
    }

    /* ===== Conexión real con el servidor ===== */
    const escHtml = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));

    async function postJSON(url, body) {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      let data = {};
      try { data = await res.json(); } catch (e) {}
      if (!res.ok) throw new Error(data.error || data.message || 'No se pudo completar la solicitud. Intenta de nuevo.');
      return data;
    }

    // Deshabilita el botón de envío mientras el servidor responde
    async function withBusy(e, fn) {
      e.preventDefault();
      const btn = e.target.querySelector('button[type="submit"]');
      const label = btn ? btn.textContent : '';
      if (btn) { btn.disabled = true; btn.textContent = 'Un momento…'; }
      showModalFeedback('Verificando…');
      try { await fn(); }
      catch (err) { showModalFeedback(err.message, 'error'); }
      finally { if (btn) { btn.disabled = false; btn.textContent = label; } }
    }

    // Guarda la sesión del cliente (una por tienda donde tiene cuenta) y entra a su área
    function saveClientSession(data, chosen) {
      const stores = (data.stores && data.stores.length)
        ? data.stores
        : [{ slug: data.portfolio.slug, name: data.portfolio.name, token: data.token, user: data.user }];
      const cur = chosen || stores[0];
      localStorage.setItem('pk_stores', JSON.stringify(stores));
      localStorage.setItem('pk_token', cur.token);
      localStorage.setItem('pk_user', JSON.stringify(cur.user));
      localStorage.setItem('pk_slug', cur.slug);
      window.location.href = '/client.html';
    }

    let loginData = null;
    function showStorePicker(data) {
      loginData = data;
      document.getElementById('storePickList').innerHTML = data.stores.map((s, i) => `
        <button type="button" data-click="pickStore" data-a1="${i}" class="w-full flex items-center justify-between p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:border-[#1D4ED8] dark:hover:border-[#38BDF8] transition-all text-left">
          <span class="font-display font-bold text-sm text-[#0F172A] dark:text-white">${escHtml(s.name)}</span>
          <span class="font-display text-xs font-bold text-[#1D4ED8] dark:text-[#38BDF8]">Entrar →</span>
        </button>`).join('');
      switchLoginView('multi-tienda');
      showModalFeedback('Credenciales verificadas. Selecciona la tienda a la que deseas entrar:', 'success');
    }

    function handleClienteLogin(e) {
      return withBusy(e, async () => {
        const data = await postJSON('/api/auth/client/login', {
          whatsapp: document.getElementById('clienteWhatsapp').value.trim(),
          pin: document.getElementById('clientePin').value.trim(),
        });
        if (data.stores && data.stores.length > 1) return showStorePicker(data);
        saveClientSession(data);
      });
    }

    let regDataTemp = {};
    function goToRegisterStep2(e) {
      e.preventDefault();
      const pin = document.getElementById('regPin').value.trim();
      const pin2 = document.getElementById('regPin2').value.trim();
      if (!/^\d{6,8}$/.test(pin)) return showModalFeedback('El PIN debe tener de 6 a 8 dígitos (solo números).', 'error');
      if (pin !== pin2) return showModalFeedback('Los PIN no coinciden.', 'error');
      regDataTemp = {
        name: document.getElementById('regName').value.trim(),
        whatsapp: document.getElementById('regWa').value.trim(),
        email: document.getElementById('regEmail').value.trim(),
        pin,
      };
      switchLoginView('crear-cuenta-2');
      loadAvailableStores();
    }

    async function loadAvailableStores() {
      const list = document.getElementById('storeSelectionList');
      list.innerHTML = '<p class="text-center text-sm text-slate-500 py-3">Cargando tiendas…</p>';
      try {
        const res = await fetch('/api/auth/client/portfolios');
        const stores = res.ok ? await res.json() : [];
        if (!Array.isArray(stores) || !stores.length) { list.innerHTML = '<p class="text-center text-sm text-red-600 py-3">No hay tiendas disponibles.</p>'; return; }
        const pre = new URLSearchParams(location.search).get('t');
        list.innerHTML = stores.map((s) => `
          <label class="flex items-center gap-3 p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/80 cursor-pointer">
            <input type="checkbox" name="store" value="${escHtml(s.slug)}" ${s.slug === pre ? 'checked' : ''} class="w-4 h-4 rounded text-[#1D4ED8] focus:ring-[#1D4ED8]" />
            <span class="text-sm font-bold text-[#0F172A] dark:text-white">${escHtml(s.name)}</span>
          </label>`).join('');
      } catch (err) {
        list.innerHTML = '<p class="text-center text-sm text-red-600 py-3">Error al cargar las tiendas.</p>';
      }
    }

    function finishClienteRegistration(e) {
      const chosen = Array.from(document.querySelectorAll('#storeSelectionList input[name="store"]:checked')).map((c) => c.value);
      if (!chosen.length) { e.preventDefault(); return showModalFeedback('Debes seleccionar al menos una tienda.', 'error'); }
      return withBusy(e, async () => {
        showModalFeedback('Creando cuenta…');
        const data = await postJSON('/api/auth/client/register', { ...regDataTemp, portfolios: chosen });
        regDataTemp = {};
        saveClientSession(data);
      });
    }

    function handleRecoverPin(e) {
      return withBusy(e, async () => {
        await postJSON('/api/auth/client/forgot-pin', {
          whatsapp: document.getElementById('recWa').value.trim(),
          email: document.getElementById('recEmail').value.trim(),
        });
        showModalFeedback('Si los datos coinciden, recibirás un enlace para crear tu nuevo PIN. Vence en 30 minutos; revisa también el spam.', 'success');
      });
    }

    function handleTiendaLogin(e) {
      return withBusy(e, async () => {
        const data = await postJSON('/api/auth/admin/login', {
          email: document.getElementById('tiendaEmail').value.trim(),
          password: document.getElementById('tiendaPassword').value,
        });
        localStorage.setItem('token', data.token);
        localStorage.setItem('user', JSON.stringify(data.user));
        if (data.portfolio) localStorage.setItem('portfolio', JSON.stringify(data.portfolio));
        window.location.href = data.user && data.user.role === 'super_admin' ? '/super.html' : '/admin.html';
      });
    }

    function handleRecoverPassword(e) {
      return withBusy(e, async () => {
        await postJSON('/api/auth/admin/forgot-password', { email: document.getElementById('recAdminEmail').value.trim() });
        showModalFeedback('Si el correo está registrado, te enviamos un enlace para crear tu nueva contraseña. Vence en 30 minutos; revisa también el spam.', 'success');
      });
    }

    // Enlace directo: /?login=client abre el acceso de clientes
    if (new URLSearchParams(location.search).get('login') === 'client') openLoginModal('cliente-login');

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeLoginModal();
      }
    });

    document.getElementById('loginModal').addEventListener('click', (e) => {
      if (e.target.id === 'loginModal') {
        closeLoginModal();
      }
    });
  
    (function () {
      const alias = { client: 'cliente-login', cliente: 'cliente-login', admin: 'tienda-login', tienda: 'tienda-login' };
      const raw = new URLSearchParams(location.search).get('login');
      const v = alias[raw] || raw;
      if (v && ['selector','cliente-login','crear-cuenta-1','tienda-login'].includes(v) && !APP_URL) {
        const go = () => openLoginModal(v);
        if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
      }
    })();

    // Región de precios (Colombia / otros países). region.js ya marcó <html data-region> en el <head>.
    function chooseRegion(region) {
      if (region !== 'co' && region !== 'intl') return;
      const html = document.documentElement;
      try { localStorage.setItem('tls-region', region); } catch (e) {}
      html.setAttribute('data-region', region);
      html.removeAttribute('data-region-suggest');
      if (regionGateReturnFocus) regionGateReturnFocus.focus({ preventScroll: true });
      regionGateReturnFocus = null;
    }

    let regionGateReturnFocus = null;
    function openRegionGate(el) {
      const html = document.documentElement;
      regionGateReturnFocus = el || null;
      html.setAttribute('data-region-suggest', html.getAttribute('data-region') === 'intl' ? 'intl' : 'co');
      html.setAttribute('data-region', 'pending');
      focusRegionGate();
    }

    function focusRegionGate() {
      const html = document.documentElement;
      if (html.getAttribute('data-region') !== 'pending') return;
      const id = html.getAttribute('data-region-suggest') === 'intl' ? 'rgOptIntl' : 'rgOptCo';
      const btn = document.getElementById(id);
      if (btn) btn.focus({ preventScroll: true });
    }

    // Mantiene el foco del teclado dentro del selector mientras está abierto.
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Tab' || document.documentElement.getAttribute('data-region') !== 'pending') return;
      const a = document.getElementById('rgOptCo'), b = document.getElementById('rgOptIntl');
      if (!a || !b) return;
      if (e.shiftKey && document.activeElement === a) { e.preventDefault(); b.focus(); }
      else if (!e.shiftKey && document.activeElement === b) { e.preventDefault(); a.focus(); }
      else if (document.activeElement !== a && document.activeElement !== b) { e.preventDefault(); a.focus(); }
    });

    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', focusRegionGate); else focusRegionGate();

    // Lista blanca de acciones que el HTML puede invocar (data-click / data-submit). Ver actions.js.
    registerActions({
      chooseRegion: (el) => chooseRegion(el.dataset.a1),
      openRegionGate: (el) => openRegionGate(el),
      toggleTheme: () => toggleTheme(),
      toggleMobileMenu: () => toggleMobileMenu(),
      closeMobileMenu: () => closeMobileMenu(),
      menuLogin: () => { closeMobileMenu(); openLoginModal('selector'); },
      highlightDemoPanel: () => highlightDemoPanel(),
      clientAddProductToLiveOrder: (el) => clientAddProductToLiveOrder(el.dataset.a1, Number(el.dataset.a2), el.dataset.a3),
      toggleDemoPaymentState: (el) => toggleDemoPaymentState(el.dataset.a1),
      resetDemoInvoice: () => resetDemoInvoice(),
      toggleFaq: (el) => toggleFaq(el),
      openLoginModal: (el) => openLoginModal(el.dataset.a1),
      closeLoginModal: () => closeLoginModal(),
      switchLoginView: (el) => switchLoginView(el.dataset.a1),
      pickStore: (el) => saveClientSession(loginData, loginData.stores[Number(el.dataset.a1)]),
      handleClienteLogin: (el, e) => handleClienteLogin(e),
      goToRegisterStep2: (el, e) => goToRegisterStep2(e),
      finishClienteRegistration: (el, e) => finishClienteRegistration(e),
      handleRecoverPin: (el, e) => handleRecoverPin(e),
      handleTiendaLogin: (el, e) => handleTiendaLogin(e),
      handleRecoverPassword: (el, e) => handleRecoverPassword(e),
    });
