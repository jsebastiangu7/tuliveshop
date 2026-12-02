/* =====================================================================
   Finanzas: costos y gastos → utilidad neta, reservas (diezmo, ofrenda,
   reinversión), gastos fijos, márgenes por producto y metas.
   Script clásico: comparte globales con admin.js (api, $, put, money, esc…).
   ===================================================================== */
(function () {
  const FIN = { tab: 'resumen', from: '', to: '', sum: null, exp: [], cats: [], rec: [], editId: null, fCat: '', fQ: '', req: 0, timer: null, loaded: false };
  const CAT_DEF = ['Arriendo', 'Servicios', 'Nómina', 'Publicidad', 'Empaques', 'Envíos asumidos', 'Comisiones', 'Transporte', 'Impuestos', 'Otros'];
  const PAY_DEF = ['Efectivo', 'Nequi', 'Daviplata', 'Bre-b', 'Transferencia', 'Tarjeta', 'Otro'];
  const PRESETS = { hoy: 'Hoy', '7d': '7 días', '30d': '30 días', mes: 'Este mes', mesant: 'Mes anterior', anio: 'Este año', todo: 'Todo' };
  const SUBTABS = () => [['resumen', 'Resumen'], ['gastos', 'Gastos'], ['fijos', 'Gastos fijos'], ['costos', 'Costos de mercancía']]
    .concat(profitConfig().christianMode ? [['diezmos', 'Diezmos y ofrendas']] : [])
    .concat([['reinv', 'Reinversión'], ['metas', 'Metas']]);
  const num = v => Number(v) || 0;
  const pct = (a, b) => (b > 0 ? (a / b * 100) : 0);
  const optList = (arr, sel) => arr.map(x => `<option${x === sel ? ' selected' : ''}>${esc(x)}</option>`).join('');
  const daysBetween = (a, b) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000);
  const rangeNote = () => 'Del ' + fmtDMY(FIN.from) + ' al ' + fmtDMY(FIN.to);

  // Estructura de la pestaña (se crea una vez)
  function ensureView() {
    const v = $('view-fin'); if (!v || v.dataset.ready) return;
    v.dataset.ready = '1';
    v.innerHTML = `
<h1>Finanzas</h1>
<p class="note">Registra tus costos y gastos para conocer la utilidad neta real, y de ahí calcula tus reservas.</p>
<div class="panel glass">
  <div class="oprange">
    <div class="opseg" id="finPresets">${Object.keys(PRESETS).map(k => `<button class="btn" data-p="${k}" data-click="finPreset" data-a1="${k}">${PRESETS[k]}</button>`).join('')}</div>
    <div class="opdates">
      <label>Desde <input id="finFrom" type="date" aria-label="Desde" data-change="finDateChanged" data-change-a1="from"></label>
      <label>Hasta <input id="finTo" type="date" aria-label="Hasta" data-change="finDateChanged" data-change-a1="to"></label>
      <button class="btn" data-click="finApply">Aplicar</button>
    </div>
  </div>
  <div id="finRange" class="note" style="margin:6px 0 0"></div>
</div>
<div id="finSubs" class="chips" style="margin:12px 0;display:flex;gap:6px;flex-wrap:wrap"></div>
<div id="finBody"></div>`;
  }

  function markPreset() {
    let hit = '';
    for (const k of Object.keys(PRESETS)) { const [a, b] = presetRange(k); if (a === FIN.from && b === FIN.to) { hit = k; break; } }
    document.querySelectorAll('#finPresets button').forEach(b => b.classList.toggle('primary', b.dataset.p === hit));
  }
  function renderSubs() {
    const tabs = SUBTABS();
    if (!tabs.some(t => t[0] === FIN.tab)) FIN.tab = 'resumen';
    put('finSubs', tabs.map(([id, n]) => `<button class="chip ${FIN.tab === id ? 'active' : ''}" data-click="finTab" data-a1="${id}">${n}</button>`).join(''));
  }

  window.finPreset = function (p) { clearTimeout(FIN.timer); const [f, t] = presetRange(p); $('finFrom').value = f; $('finTo').value = t; FIN.from = f; FIN.to = t; markPreset(); loadFinance(); };
  window.finApply = function () { clearTimeout(FIN.timer); syncDates(); markPreset(); loadFinance(); };
  window.finDateChanged = function (which) {
    const fe = $('finFrom'), te = $('finTo'); if (!fe.value || !te.value) return;
    if (fe.value > te.value) { if (which === 'from') te.value = fe.value; else fe.value = te.value; }
    syncDates(); markPreset(); clearTimeout(FIN.timer); FIN.timer = setTimeout(loadFinance, 350);
  };
  function syncDates() { FIN.from = $('finFrom').value || FIN.from; FIN.to = $('finTo').value || FIN.to; }
  window.finTab = function (id) { FIN.tab = id; FIN.editId = null; renderSubs(); renderBody(); };

  window.loadFinance = async function () {
    ensureView();
    if (!FIN.from) { const [f, t] = presetRange('mes'); FIN.from = f; FIN.to = t; $('finFrom').value = f; $('finTo').value = t; }
    markPreset();
    const my = ++FIN.req, qs = '?from=' + FIN.from + '&to=' + FIN.to;
    put('finRange', rangeNote());
    try {
      if (!CFG) CFG = await api('/api/admin/settings');
      const [sum, ex, rec, goals, dons, prods, an] = await Promise.all([
        api('/api/admin/finance/summary' + qs), api('/api/admin/expenses' + qs), api('/api/admin/expenses/recurring'),
        api('/api/admin/goals'), api('/api/admin/donations'), api('/api/admin/products'), api('/api/admin/analytics'),
      ]);
      if (my !== FIN.req) return;                       // llegó una respuesta de un rango anterior
      FIN.sum = sum; FIN.exp = ex.expenses; FIN.cats = ex.categories; FIN.rec = rec; GOALS = goals; DONATIONS = dons; PRODUCTS = prods; ANALYTICS = an;
      FIN.loaded = true;
    } catch (e) { if (my === FIN.req) { put('finBody', '<div class="empty">⚠ ' + esc(e.message) + ' <button class="btn" data-click="loadFinance">↻ Reintentar</button></div>'); } return; }
    renderSubs(); renderBody();
  };
  window.finRefreshGoals = function () { if (FIN.loaded && FIN.tab === 'metas') renderBody(); };

  function renderBody() {
    if (!FIN.loaded) return;
    const fn = { resumen: viewResumen, gastos: viewGastos, fijos: viewFijos, costos: viewCostos, diezmos: viewDiezmos, reinv: viewReinv, metas: viewMetas }[FIN.tab];
    try { fn(); } catch (e) { console.warn(e); put('finBody', '<div class="empty">⚠ No se pudo mostrar esta sección: ' + esc(e.message) + '</div>'); }
  }

  /* ---------- cálculos ---------- */
  function figures(S) {
    const ventas = num(S.ventas), costo = num(S.costo) + num(S.envio_compra), gastos = num(S.gastos_total);
    const bruta = ventas - costo, neta = bruta - gastos;
    return { ventas, costo, bruta, gastos, neta };
  }
  const monthNet = m => num(m.ventas) - num(m.costo) - num(m.envio) - num(m.gastos);
  function reserves(neta) {
    const pc = profitConfig(), base = Math.max(0, neta);
    const diezmo = pc.christianMode ? base * pc.diezmoPct / 100 : 0, ofrenda = pc.christianMode ? base * pc.ofrendaPct / 100 : 0;
    const reinv = pc.reinvEnabled ? base * pc.reinvPct / 100 : 0;
    return { diezmo, ofrenda, reinv, libre: neta - diezmo - ofrenda - reinv };
  }

  /* ---------- 1. Resumen ---------- */
  function viewResumen() {
    const S = FIN.sum, f = figures(S), r = reserves(f.neta), pc = profitConfig();
    const since = S.last_expense_date ? daysBetween(S.last_expense_date, S.today) : null;
    const warn = since === null
      ? 'Aún no has registrado ningún gasto: lo que ves como «utilidad neta» es en realidad utilidad bruta.'
      : (since > 15 ? `No has registrado gastos en ${since} días. Si hubo gastos, tu utilidad neta real es menor a la mostrada.` : '');
    const row = (label, val, cls, sub) => `<tr class="${cls || ''}"><td>${label}${sub ? ` <span class="note">${sub}</span>` : ''}</td><td style="text-align:right"><b>${money(val)}</b></td></tr>`;
    const keys = S.months.map(m => mesLabel(m.month));
    const reservesCards = `
  ${pc.christianMode ? `<div class="card"><div class="label">Diezmo (${pc.diezmoPct}%)</div><div class="metric">${money(r.diezmo)}</div></div>
  <div class="card"><div class="label">Ofrenda (${pc.ofrendaPct}%)</div><div class="metric">${money(r.ofrenda)}</div></div>` : ''}
  <div class="card"><div class="label">Reinversión sugerida${pc.reinvEnabled ? ' (' + pc.reinvPct + '%)' : ''}</div><div class="metric">${pc.reinvEnabled ? money(r.reinv) : 'Desactivada'}</div></div>
  <div class="card"><div class="label">Libre para ti</div><div class="metric" style="${r.libre < 0 ? 'color:var(--danger,#c0392b)' : ''}">${money(r.libre)}</div><div class="note">neta menos reservas</div></div>`;
    put('finBody', `
${warn ? `<div class="panel glass" style="border-left:4px solid var(--warn,#e0a100)"><b>⚠ ${esc(warn)}</b> <button class="btn" data-click="finTab" data-a1="gastos">Registrar gasto</button></div>` : ''}
<div class="grid cards3">
  <div class="card"><div class="label">Utilidad bruta</div><div class="metric">${money(f.bruta)}</div><div class="note">margen ${pct(f.bruta, f.ventas).toFixed(1)}%</div></div>
  <div class="card"><div class="label">Gastos del periodo</div><div class="metric">${money(f.gastos)}</div><div class="note">${S.gastos_por_categoria.reduce((a, c) => a + c.n, 0)} registro(s)</div></div>
  <div class="card"><div class="label">Utilidad neta</div><div class="metric" style="${f.neta < 0 ? 'color:var(--danger,#c0392b)' : ''}">${money(f.neta)}</div><div class="note">margen neto ${pct(f.neta, f.ventas).toFixed(1)}%</div></div>
</div>
<div class="grid dashboard-grid" style="margin-top:14px">
  <div class="panel glass"><h2>De la venta a la utilidad neta</h2>
    <div class="tablewrap"><table class="adm"><tbody>
      ${row('Ventas', f.ventas)}
      ${row('− Costo de la mercancía vendida', -num(S.costo), '', '')}
      ${row('− Envío de compra de esa mercancía', -num(S.envio_compra), '', '')}
      ${row('= Utilidad bruta', f.bruta, 'sub')}
      ${row('− Gastos (arriendo, servicios, comisiones, envíos asumidos…)', -f.gastos)}
      ${row('= Utilidad neta', f.neta, 'sub')}
    </tbody></table></div>
    <div class="note" style="margin-top:6px">Se calcula sobre lo vendido en el periodo. Cobrado en el periodo: ${money(S.cobrado)}.</div>
  </div>
  <div class="panel glass"><h2>Gastos por categoría</h2><div id="finChCat"></div></div>
</div>
<div class="panel glass" style="margin-top:14px"><h2>Reservas sobre la utilidad neta</h2>
  <div class="grid cards3">${reservesCards}</div>
  ${f.neta <= 0 ? '<div class="note" style="margin-top:6px">Con utilidad neta en cero o negativa no se calculan reservas.</div>' : ''}
  <div class="fgrid" style="margin-top:12px;align-items:end">
    ${pc.christianMode ? `<div class="field"><label>Diezmo (% utilidad neta)</label><input id="fcDiezmo" type="number" min="0" max="100" value="${pc.diezmoPct}"></div>
    <div class="field"><label>Ofrenda (% utilidad neta)</label><input id="fcOfrenda" type="number" min="0" max="100" value="${pc.ofrendaPct}"></div>` : ''}
    <div class="field"><label>Reinversión sugerida</label><select id="fcReinv"><option value="1"${pc.reinvEnabled ? ' selected' : ''}>Habilitada</option><option value="0"${pc.reinvEnabled ? '' : ' selected'}>Deshabilitada</option></select></div>
    <div class="field"><label>% de reinversión</label><input id="fcReinvPct" type="number" min="0" max="100" value="${pc.reinvPct}"></div>
    <div class="field"><label>&nbsp;</label><button class="btn primary" data-click="finSaveCfg">Guardar porcentajes</button></div>
  </div>
</div>
<div class="panel glass" style="margin-top:14px"><h2>Utilidad bruta, gastos y neta (12 meses)</h2><div id="finChSeries"></div></div>`);
    chartDonut('finChCat', S.gastos_por_categoria.map(c => ({ label: c.category, value: c.total })), { label: 'Gastos por categoría' });
    chartBars('finChSeries', keys, [
      { name: 'Utilidad bruta', values: S.months.map(m => num(m.ventas) - num(m.costo) - num(m.envio)), color: CH_COLORS[0] },
      { name: 'Gastos', values: S.months.map(m => num(m.gastos)), color: CH_COLORS[3] },
      { name: 'Utilidad neta', values: S.months.map(monthNet), color: CH_COLORS[1] },
    ], { label: 'Utilidad por mes' });
  }
  window.finSaveCfg = async function () {
    const c = profitConfig();
    const pc = {
      christianMode: c.christianMode,
      diezmoPct: $('fcDiezmo') ? Math.max(0, Math.min(100, num($('fcDiezmo').value))) : c.diezmoPct,
      ofrendaPct: $('fcOfrenda') ? Math.max(0, Math.min(100, num($('fcOfrenda').value))) : c.ofrendaPct,
      reinvEnabled: $('fcReinv').value === '1',
      reinvPct: Math.max(0, Math.min(100, num($('fcReinvPct').value))),
    };
    try { await api('/api/admin/settings', { method: 'PUT', body: { profit_config: pc } }); CFG.profit_config = pc; toast('✔ Porcentajes guardados'); renderBody(); }
    catch (e) { toast('⚠ ' + e.message); }
  };

  /* ---------- 2. Gastos ---------- */
  function expForm(e) {
    const cats = [...new Set(CAT_DEF.concat(FIN.cats))];
    return `<div class="fgrid" style="align-items:end">
    <div class="field"><label>Fecha</label><input id="feDate" type="date" value="${e ? esc(e.expense_date) : today()}"></div>
    <div class="field" style="flex:2"><label>Concepto</label><input id="feConcept" maxlength="120" value="${e ? esc(e.concept) : ''}" placeholder="Ej: Arriendo bodega, comisiones del mes"></div>
    <div class="field"><label>Categoría</label><input id="feCat" list="feCats" maxlength="60" value="${e ? esc(e.category) : ''}" placeholder="Elige o escribe"><datalist id="feCats">${cats.map(c => `<option value="${esc(c)}">`).join('')}</datalist></div>
    <div class="field"><label>Valor</label><input id="feAmount" type="number" min="0" value="${e ? e.amount : ''}"></div>
    <div class="field"><label>Medio de pago</label><select id="fePay"><option value="">—</option>${optList(PAY_DEF, e && e.payment_method)}</select></div>
    <div class="field" style="flex:2"><label>Nota</label><input id="feNote" maxlength="300" value="${e ? esc(e.note || '') : ''}"></div>
    <div class="field"><label>&nbsp;</label><span><button class="btn primary" data-click="finSaveExpense">${e ? 'Guardar cambios' : 'Registrar gasto'}</button>${e ? ' <button class="btn" data-click="finCancelEdit">Cancelar</button>' : ''}</span></div>
  </div>`;
  }
  function viewGastos() {
    const q = FIN.fQ.toLowerCase();
    const list = FIN.exp.filter(e => (!FIN.fCat || e.category === FIN.fCat) && (!q || (e.concept + ' ' + (e.note || '')).toLowerCase().includes(q)));
    const total = list.reduce((a, e) => a + e.amount, 0);
    const byCat = {}; list.forEach(e => { byCat[e.category] = (byCat[e.category] || 0) + e.amount; });
    const editing = FIN.editId ? FIN.exp.find(e => e.id === FIN.editId) : null;
    put('finBody', `
<div class="panel glass"><h2>${editing ? 'Editar gasto' : 'Registrar gasto'}</h2>${expForm(editing)}
  <div class="note" style="margin-top:8px">${ic('lightbulb')} Comisiones de pasarelas y envíos asumidos: regístralos como un gasto mensual general (no por pedido).</div></div>
<div class="panel glass" style="margin-top:14px">
  <h2>Gastos del periodo</h2>
  <div class="fgrid" style="align-items:end;margin-bottom:10px">
    <div class="field"><label>Categoría</label><select id="ffCat" data-change="finFilter"><option value="">Todas</option>${optList([...new Set(FIN.cats.concat(Object.keys(byCat)))].sort(), FIN.fCat)}</select></div>
    <div class="field"><label>Buscar</label><input id="ffQ" value="${esc(FIN.fQ)}" placeholder="Concepto o nota" data-input="finFilter" data-input-a1="@true"></div>
    <div class="field"><label>Total filtrado</label><div class="metric">${money(total)}</div></div>
  </div>
  ${list.length ? `<div class="tablewrap"><table class="adm"><thead><tr><th>Fecha</th><th>Concepto</th><th>Categoría</th><th>Medio</th><th style="text-align:right">Valor</th><th>Nota</th><th></th></tr></thead><tbody>${list.map(e => `<tr><td>${esc(fmtDMY(e.expense_date) || e.expense_date)}</td><td><b>${esc(e.concept)}</b>${e.recurring_id ? ' <span class="pill">fijo</span>' : ''}</td><td>${esc(e.category)}</td><td>${esc(e.payment_method || '—')}</td><td style="text-align:right">${money(e.amount)}</td><td>${esc(e.note || '')}</td><td class="acts"><button class="btn" data-click="finEditExpense" data-a1="${e.id}">Editar</button><button class="btn danger" data-click="finDelExpense" data-a1="${e.id}">Eliminar</button></td></tr>`).join('')}</tbody></table></div>`
    : '<div class="empty">Sin gastos en este periodo con esos filtros.</div>'}
</div>
<div class="panel glass" style="margin-top:14px"><h2>Total por categoría</h2><div id="finChExpCat"></div></div>`);
    chartHBars('finChExpCat', Object.entries(byCat).map(([label, value]) => ({ label, value })).sort((a, b) => b.value - a.value));
    if ($('ffQ') && FIN._refocus) { const el = $('ffQ'); el.focus(); el.setSelectionRange(el.value.length, el.value.length); FIN._refocus = false; }
  }
  window.finFilter = function (typing) { FIN.fCat = $('ffCat').value; FIN.fQ = $('ffQ').value.trim(); FIN._refocus = !!typing; viewGastos(); };
  window.finEditExpense = function (id) { FIN.editId = id; viewGastos(); window.scrollTo({ top: 0, behavior: 'smooth' }); };
  window.finCancelEdit = function () { FIN.editId = null; viewGastos(); };
  window.finSaveExpense = async function () {
    const body = { expense_date: $('feDate').value, concept: $('feConcept').value.trim(), category: $('feCat').value.trim() || 'Otros', amount: num($('feAmount').value), payment_method: $('fePay').value, note: $('feNote').value.trim() };
    if (!body.concept) return toast('⚠ Escribe el concepto');
    if (!(body.amount > 0)) return toast('⚠ El valor debe ser mayor a 0');
    try {
      if (FIN.editId) await api('/api/admin/expenses/' + FIN.editId, { method: 'PUT', body }); else await api('/api/admin/expenses', { method: 'POST', body });
      toast(FIN.editId ? '✔ Gasto actualizado' : '✔ Gasto registrado'); FIN.editId = null; await loadFinance();
    } catch (e) { toast('⚠ ' + e.message); }
  };
  window.finDelExpense = async function (id) {
    if (!confirm('¿Eliminar este gasto?')) return;
    try { await api('/api/admin/expenses/' + id, { method: 'DELETE' }); toast('Gasto eliminado'); await loadFinance(); } catch (e) { toast('⚠ ' + e.message); }
  };

  /* ---------- 3. Gastos fijos ---------- */
  function viewFijos() {
    const act = FIN.rec.filter(r => r.active);
    const mensual = act.reduce((a, r) => a + (r.frequency === 'weekly' ? r.amount * 52 / 12 : r.amount), 0);
    const cats = [...new Set(CAT_DEF.concat(FIN.cats))];
    put('finBody', `
<div class="panel glass"><h2>Nuevo gasto fijo</h2>
  <p class="note">Se registra solo cada mes (o cada semana) en la fecha que indiques. Úsalo para arriendo, internet, nómina, suscripciones.</p>
  <div class="fgrid" style="align-items:end">
    <div class="field" style="flex:2"><label>Concepto</label><input id="frConcept" maxlength="120"></div>
    <div class="field"><label>Categoría</label><input id="frCat" list="frCats" maxlength="60" placeholder="Elige o escribe"><datalist id="frCats">${cats.map(c => `<option value="${esc(c)}">`).join('')}</datalist></div>
    <div class="field"><label>Valor</label><input id="frAmount" type="number" min="0"></div>
    <div class="field"><label>Frecuencia</label><select id="frFreq"><option value="monthly">Mensual</option><option value="weekly">Semanal</option></select></div>
    <div class="field"><label>Primer cobro</label><input id="frStart" type="date" value="${today()}"></div>
    <div class="field"><label>&nbsp;</label><button class="btn primary" data-click="finSaveRec">Agregar</button></div>
  </div>
  <div class="note" style="margin-top:6px">Si el primer cobro es una fecha pasada, se registran los periodos que ya vencieron.</div>
</div>
<div class="panel glass" style="margin-top:14px"><h2>Gastos fijos</h2>
  <div class="note" style="margin-bottom:8px">Costo fijo mensual equivalente (activos): <b>${money(mensual)}</b></div>
  ${FIN.rec.length ? `<div class="tablewrap"><table class="adm"><thead><tr><th>Concepto</th><th>Categoría</th><th>Frecuencia</th><th style="text-align:right">Valor</th><th>Próximo cobro</th><th>Estado</th><th></th></tr></thead><tbody>${FIN.rec.map(r => `<tr><td><b>${esc(r.concept)}</b></td><td>${esc(r.category)}</td><td>${r.frequency === 'weekly' ? 'Semanal' : 'Mensual'}</td><td style="text-align:right">${money(r.amount)}</td><td>${r.active ? esc(r.next_due) : '—'}</td><td>${r.active ? '<span class="pill ok">Activo</span>' : '<span class="pill">Pausado</span>'}</td><td class="acts"><button class="btn" data-click="finToggleRec" data-a1="${r.id}" data-a2="@j:${!r.active}">${r.active ? 'Pausar' : 'Reanudar'}</button><button class="btn" data-click="finEditRec" data-a1="${r.id}">Editar valor</button><button class="btn danger" data-click="finDelRec" data-a1="${r.id}">Eliminar</button></td></tr>`).join('')}</tbody></table></div>`
    : '<div class="empty">Aún no tienes gastos fijos.</div>'}
</div>`);
  }
  window.finSaveRec = async function () {
    const body = { concept: $('frConcept').value.trim(), category: $('frCat').value.trim() || 'Otros', amount: num($('frAmount').value), frequency: $('frFreq').value, start_date: $('frStart').value };
    if (!body.concept) return toast('⚠ Escribe el concepto');
    if (!(body.amount > 0)) return toast('⚠ El valor debe ser mayor a 0');
    try { await api('/api/admin/expenses/recurring', { method: 'POST', body }); toast('✔ Gasto fijo creado'); await loadFinance(); } catch (e) { toast('⚠ ' + e.message); }
  };
  window.finToggleRec = async function (id, active) { try { await api('/api/admin/expenses/recurring/' + id, { method: 'PUT', body: { active } }); await loadFinance(); toast(active ? '✔ Reanudado' : 'Pausado'); } catch (e) { toast('⚠ ' + e.message); } };
  window.finEditRec = async function (id) {
    const r = FIN.rec.find(x => x.id === id); if (!r) return;
    const v = prompt('Nuevo valor para «' + r.concept + '» (aplica a los próximos cobros; los ya registrados no cambian):', r.amount); if (v === null) return;
    if (!(num(v) > 0)) return toast('⚠ El valor debe ser mayor a 0');
    try { await api('/api/admin/expenses/recurring/' + id, { method: 'PUT', body: { amount: num(v) } }); await loadFinance(); toast('✔ Actualizado'); } catch (e) { toast('⚠ ' + e.message); }
  };
  window.finDelRec = async function (id) {
    if (!confirm('¿Eliminar este gasto fijo? Los gastos que ya se registraron se conservan.')) return;
    try { await api('/api/admin/expenses/recurring/' + id, { method: 'DELETE' }); await loadFinance(); toast('Gasto fijo eliminado'); } catch (e) { toast('⚠ ' + e.message); }
  };

  /* ---------- 4. Costos de mercancía ---------- */
  function viewCostos() {
    const low = num(FIN.lowPct) || 20;
    const rows = PRODUCTS.filter(p => num(p.price) > 0).map(p => {
      const cost = num(p.cost), ship = num(p.shipping_cost), unit = num(p.price) - cost - ship;
      const m = pct(unit, num(p.price));
      const flag = cost <= 0 ? 'nocost' : (unit < 0 ? 'loss' : (m < low ? 'low' : ''));
      return { p, cost, ship, unit, m, flag };
    }).sort((a, b) => (a.flag === 'nocost') - (b.flag === 'nocost') || a.m - b.m);
    const n = k => rows.filter(r => r.flag === k).length;
    const tag = f => f === 'loss' ? '<span class="pill" style="color:var(--danger,#c0392b)">Pierdes dinero</span>' : f === 'low' ? '<span class="pill">Margen bajo</span>' : f === 'nocost' ? '<span class="pill">Sin costo</span>' : '<span class="pill ok">OK</span>';
    put('finBody', `
<div class="panel glass"><h2>Margen por producto</h2>
  <p class="note">Margen = precio − costo − envío de compra. Edita costos en Inventario.</p>
  <div class="fgrid" style="align-items:end;margin-bottom:10px">
    <div class="field"><label>Alertar margen menor a (%)</label><input id="fmLow" type="number" min="0" max="100" value="${low}" data-change="FINLOW" data-change-a1="@value"></div>
    <div class="field"><label>Resumen</label><div><b>${n('loss')}</b> en pérdida · <b>${n('low')}</b> margen bajo · <b>${n('nocost')}</b> sin costo</div></div>
  </div>
  ${n('nocost') ? `<div class="note" style="margin-bottom:8px">⚠ Los productos «sin costo» inflan tu utilidad: se venden como si fueran 100% ganancia.</div>` : ''}
  ${rows.length ? `<div class="tablewrap"><table class="adm"><thead><tr><th>Producto</th><th style="text-align:right">Precio</th><th style="text-align:right">Costo</th><th style="text-align:right">Envío</th><th style="text-align:right">Ganancia unit.</th><th style="text-align:right">Margen</th><th>Estado</th></tr></thead><tbody>${rows.map(r => `<tr><td><b>${esc(r.p.name)}</b></td><td style="text-align:right">${money(r.p.price)}</td><td style="text-align:right">${money(r.cost)}</td><td style="text-align:right">${money(r.ship)}</td><td style="text-align:right">${money(r.unit)}</td><td style="text-align:right">${r.m.toFixed(1)}%</td><td>${tag(r.flag)}</td></tr>`).join('')}</tbody></table></div>` : '<div class="empty">Sin productos con precio.</div>'}
</div>`);
  }
  window.FINLOW = function (v) { FIN.lowPct = num(v); viewCostos(); };

  /* ---------- 5. Diezmos y ofrendas ---------- */
  const KIND_LABEL = { diezmo: 'Diezmo', ofrenda: 'Ofrenda', donacion: 'Donación' };
  function viewDiezmos() {
    const S = FIN.sum, pc = profitConfig();
    const calc = S.months.map(m => { const b = Math.max(0, monthNet(m)); return { month: m.month, diezmo: b * pc.diezmoPct / 100, ofrenda: b * pc.ofrendaPct / 100 }; });
    const given = {}; DONATIONS.forEach(d => { const k = String(d.donation_date || '').slice(0, 7); given[k] = (given[k] || 0) + num(d.amount); });
    const f = figures(S), r = reserves(f.neta);
    const delRange = DONATIONS.filter(d => String(d.donation_date).slice(0, 10) >= FIN.from && String(d.donation_date).slice(0, 10) <= FIN.to);
    const delTot = delRange.reduce((a, d) => a + num(d.amount), 0);
    const calc12 = calc.reduce((a, c) => a + c.diezmo + c.ofrenda, 0), give12 = S.months.reduce((a, m) => a + (given[m.month] || 0), 0);
    put('finBody', `
<div class="grid cards3">
  <div class="card"><div class="label">Diezmo del periodo (${pc.diezmoPct}%)</div><div class="metric">${money(r.diezmo)}</div><div class="note">sobre utilidad neta ${money(f.neta)}</div></div>
  <div class="card"><div class="label">Ofrenda del periodo (${pc.ofrendaPct}%)</div><div class="metric">${money(r.ofrenda)}</div></div>
  <div class="card"><div class="label">Entregado en el periodo</div><div class="metric">${money(delTot)}</div><div class="note">${delRange.length} entrega(s)</div></div>
</div>
<div class="panel glass" style="margin-top:14px"><h2>Calculado vs entregado (12 meses)</h2>
  <div class="note" style="margin-bottom:8px">Pendiente acumulado de los 12 meses: <b>${money(Math.max(0, calc12 - give12))}</b> (calculado ${money(calc12)} · entregado ${money(give12)})</div>
  <div id="finChDz"></div>
  <div class="tablewrap" style="margin-top:10px"><table class="adm"><thead><tr><th>Mes</th><th style="text-align:right">Diezmo</th><th style="text-align:right">Ofrenda</th><th style="text-align:right">Calculado</th><th style="text-align:right">Entregado</th><th style="text-align:right">Pendiente</th></tr></thead><tbody>${calc.map(c => { const g = given[c.month] || 0, t = c.diezmo + c.ofrenda; return `<tr><td>${esc(mesLabel(c.month))}</td><td style="text-align:right">${money(c.diezmo)}</td><td style="text-align:right">${money(c.ofrenda)}</td><td style="text-align:right">${money(t)}</td><td style="text-align:right">${money(g)}</td><td style="text-align:right">${money(t - g)}</td></tr>`; }).join('')}</tbody></table></div>
</div>
<div class="panel glass" style="margin-top:14px"><h2>Registrar entrega</h2>
  <div class="fgrid" style="align-items:end">
    <div class="field"><label>Tipo</label><select id="fdKind"><option value="diezmo">Diezmo</option><option value="ofrenda">Ofrenda</option><option value="donacion">Donación</option></select></div>
    <div class="field"><label>Entidad / destinatario</label><input id="fdEntity"></div>
    <div class="field"><label>Valor</label><input id="fdAmount" type="number" min="0"></div>
    <div class="field"><label>Certificado / comprobante</label><input id="fdCert"></div>
    <div class="field"><label>Fecha</label><input id="fdDate" type="date" value="${today()}"></div>
    <div class="field"><label>Nota</label><input id="fdNote"></div>
    <div class="field"><label>&nbsp;</label><button class="btn primary" data-click="finSaveDonation">Registrar</button></div>
  </div>
  <div id="finDonList" style="margin-top:14px">${DONATIONS.length ? `<div class="tablewrap"><table class="adm"><thead><tr><th>Fecha</th><th>Tipo</th><th>Entidad</th><th style="text-align:right">Valor</th><th>Certificado</th><th>Nota</th><th></th></tr></thead><tbody>${DONATIONS.map(d => `<tr><td>${esc(fmtDMY(d.donation_date))}</td><td>${esc(KIND_LABEL[d.kind] || 'Donación')}</td><td><b>${esc(d.entity)}</b></td><td style="text-align:right">${money(d.amount)}</td><td>${esc(d.certificate || '—')}</td><td>${esc(d.note || '')}</td><td class="acts"><button class="btn danger" data-click="finDelDonation" data-a1="${d.id}">Eliminar</button></td></tr>`).join('')}</tbody></table></div>` : '<p class="note">Sin entregas registradas.</p>'}</div>
</div>`);
    chartBars('finChDz', calc.map(c => mesLabel(c.month)), [
      { name: 'Calculado', values: calc.map(c => c.diezmo + c.ofrenda), color: CH_COLORS[0] },
      { name: 'Entregado', values: calc.map(c => given[c.month] || 0), color: CH_COLORS[2] },
    ], { label: 'Calculado vs entregado' });
  }
  window.finSaveDonation = async function () {
    const body = { kind: $('fdKind').value, entity: $('fdEntity').value.trim(), amount: num($('fdAmount').value), certificate: $('fdCert').value.trim(), donation_date: $('fdDate').value || today(), note: $('fdNote').value.trim() };
    if (!body.entity) return toast('⚠ Escribe la entidad o destinatario');
    if (!(body.amount > 0)) return toast('⚠ El valor debe ser mayor a 0');
    try { await api('/api/admin/donations', { method: 'POST', body }); toast('✔ Entrega registrada'); DONATIONS = await api('/api/admin/donations'); renderBody(); } catch (e) { toast('⚠ ' + e.message); }
  };
  window.finDelDonation = async function (id) {
    if (!confirm('¿Eliminar esta entrega?')) return;
    try { await api('/api/admin/donations/' + id, { method: 'DELETE' }); DONATIONS = await api('/api/admin/donations'); renderBody(); toast('Entrega eliminada'); } catch (e) { toast('⚠ ' + e.message); }
  };

  /* ---------- 6. Reinversión ---------- */
  function viewReinv() {
    const S = FIN.sum, pc = profitConfig(), f = figures(S), r = reserves(f.neta);
    const real = PRODUCTS.filter(p => { const d = String(p.purchase_date || '').slice(0, 10); return d >= FIN.from && d <= FIN.to; })
      .reduce((a, p) => a + num(p.stock) * (num(p.cost) + num(p.shipping_cost)), 0);
    const keys = S.months.map(m => m.month);
    // Qué reponer primero: lo que más se vende, con menos días de inventario
    const t = today(), from30 = addDaysStr(t, -29), sold = {};
    (ANALYTICS ? ANALYTICS.salesLines : []).forEach(l => { if (String(l.fecha) >= from30) sold[l.producto] = (sold[l.producto] || 0) + num(l.qty); });
    const rank = PRODUCTS.filter(p => sold[p.name]).map(p => {
      const u = sold[p.name], av = Math.max(0, num(p.available)), perDay = u / 30, cover = perDay > 0 ? av / perDay : 999;
      return { p, u, av, cover, unit: num(p.price) - num(p.cost) - num(p.shipping_cost) };
    }).sort((a, b) => a.cover - b.cover).slice(0, 10);
    put('finBody', `
${pc.reinvEnabled ? '' : '<div class="panel glass"><b>La reinversión sugerida está deshabilitada.</b> Actívala en Resumen → «Reservas sobre la utilidad neta».</div>'}
<div class="grid cards3">
  <div class="card"><div class="label">Reinversión sugerida${pc.reinvEnabled ? ' (' + pc.reinvPct + '%)' : ''}</div><div class="metric">${pc.reinvEnabled ? money(r.reinv) : '—'}</div><div class="note">sobre utilidad neta ${money(f.neta)}</div></div>
  <div class="card"><div class="label">Invertido en inventario</div><div class="metric">${money(real)}</div><div class="note">productos ingresados en el periodo</div></div>
  <div class="card"><div class="label">Diferencia</div><div class="metric">${pc.reinvEnabled ? money(r.reinv - real) : '—'}</div><div class="note">${pc.reinvEnabled ? (r.reinv - real >= 0 ? 'te falta invertir' : 'invertiste de más') : ''}</div></div>
</div>
<div class="grid dashboard-grid" style="margin-top:14px">
  <div class="panel glass"><h2>Sugerida vs real (12 meses)</h2><div id="finChReinv"></div></div>
  <div class="panel glass"><h2>Qué reponer primero (últimos 30 días)</h2>
    ${rank.length ? `<div class="tablewrap"><table class="adm"><thead><tr><th>Producto</th><th style="text-align:right">Vendidos</th><th style="text-align:right">Disponibles</th><th style="text-align:right">Alcanza</th><th style="text-align:right">Ganancia unit.</th></tr></thead><tbody>${rank.map(x => `<tr><td><b>${esc(x.p.name)}</b></td><td style="text-align:right">${x.u}</td><td style="text-align:right">${x.av}</td><td style="text-align:right">${x.cover >= 999 ? '—' : (x.cover < 1 ? '< 1 día' : Math.round(x.cover) + ' días')}${x.cover < 14 ? ' <span class="dot-red" aria-label="Alerta"></span>' : ''}</td><td style="text-align:right">${money(x.unit)}</td></tr>`).join('')}</tbody></table></div><div class="note" style="margin-top:6px"><span class="dot-red"></span> = menos de 14 días de inventario al ritmo actual.</div>` : '<div class="empty">Sin ventas en los últimos 30 días para sugerir.</div>'}
  </div>
</div>`);
    chartBars('finChReinv', keys.map(mesLabel), [
      { name: 'Reinversión sugerida', values: S.months.map(m => Math.max(0, monthNet(m)) * (pc.reinvEnabled ? pc.reinvPct : 0) / 100), color: CH_COLORS[0] },
      { name: 'Invertido en inventario', values: keys.map(k => investmentOf(k)), color: CH_COLORS[2] },
    ], { label: 'Reinversión sugerida vs real' });
  }

  /* ---------- 7. Metas ---------- */
  function viewMetas() {
    put('finBody', `
<div class="panel glass"><h2>Metas (máximo 3)</h2>
  <div class="fgrid" style="align-items:end">
    <div class="field" style="flex:2"><label>Nombre de la meta</label><input id="gcName"></div>
    <div class="field"><label>Monto meta</label><input id="gcTarget" type="number" min="0"></div>
    <div class="field"><label>&nbsp;</label><button class="btn primary" data-click="saveGoal">Agregar meta</button></div>
    <div class="field"><label>&nbsp;</label><button class="btn" data-click="openGoalPay">+ Registrar aporte</button></div>
  </div>
  <div id="goalsCfg" style="margin-top:14px"></div>
</div>`);
    renderGoalsCfg();
  }
  window.renderGoalsCfg = function () {
    put('goalsCfg', GOALS.length ? '<div class="tablewrap"><table class="adm"><thead><tr><th>Meta</th><th>Avance</th><th>Meta</th><th>Aportado</th><th>Activa</th><th></th></tr></thead><tbody>' +
      GOALS.map(g => { const p = g.target > 0 ? Math.min(100, g.contributed / g.target * 100) : 0; return `<tr><td><b>${esc(g.name)}</b></td><td style="min-width:140px"><span class="bar" style="display:block"><b style="display:block;height:8px;border-radius:4px;width:${p.toFixed(1)}%;background:${p >= 100 ? 'var(--ok)' : CH_COLORS[0]}"></b></span><span class="note">${p.toFixed(0)}%</span></td><td>${money(g.target)}</td><td>${money(g.contributed)}</td><td>${g.active ? '<span class="pill ok">Sí</span>' : '<span class="pill">No</span>'}</td><td class="acts"><button class="btn" data-click="toggleGoal" data-a1="${g.id}" data-a2="@j:${!g.active}">${g.active ? 'Inactivar' : 'Activar'}</button><button class="btn" data-click="editGoal" data-a1="${g.id}">Editar</button><button class="btn danger" data-click="delGoal" data-a1="${g.id}">Eliminar</button></td></tr>`; }).join('') + '</tbody></table></div>'
      : '<p class="note">Sin metas aún (máximo 3).</p>');
  };
  window.saveGoal = async function () {
    try {
      await api('/api/admin/goals', { method: 'POST', body: { name: $('gcName').value.trim(), target: Number($('gcTarget').value) || 0 } });
      toast('✔ Meta creada'); GOALS = await api('/api/admin/goals'); viewMetas();
    } catch (e) { toast('⚠ ' + e.message); }
  };
  window.toggleGoal = async function (id, active) {
    try { await api('/api/admin/goals/' + id, { method: 'PUT', body: { active } }); GOALS = await api('/api/admin/goals'); renderGoalsCfg(); toast('✔ Meta actualizada'); } catch (e) { toast('⚠ ' + e.message); }
  };
  window.editGoal = async function (id) {
    const g = GOALS.find(x => x.id === id); if (!g) return;
    const name = prompt('Nombre de la meta:', g.name); if (name === null) return;
    const target = prompt('Monto meta:', g.target); if (target === null) return;
    try { await api('/api/admin/goals/' + id, { method: 'PUT', body: { name, target: Number(target) || 0 } }); GOALS = await api('/api/admin/goals'); renderGoalsCfg(); toast('✔ Meta actualizada'); } catch (e) { toast('⚠ ' + e.message); }
  };
  window.delGoal = async function (id) {
    if (!confirm('¿Eliminar esta meta y sus aportes?')) return;
    try { await api('/api/admin/goals/' + id, { method: 'DELETE' }); GOALS = await api('/api/admin/goals'); renderGoalsCfg(); toast('Meta eliminada'); } catch (e) { toast('⚠ ' + e.message); }
  };

  /* ---------- registro en la navegación ---------- */
  if (typeof TABS !== 'undefined' && !TABS.some(t => t[0] === 'fin')) {
    const i = TABS.findIndex(t => t[0] === 'logis');
    TABS.splice(i < 0 ? TABS.length : i, 0, ['fin', 'Finanzas']);
  }
  if (typeof LOADERS !== 'undefined') LOADERS.fin = window.loadFinance;
  if (typeof renderTabs === 'function') try { renderTabs(); } catch (e) { /* aún sin sesión */ }
})();
