(function () {
  var token = new URLSearchParams(location.search).get('t') || '';
  var $ = function (id) { return document.getElementById(id); };
  function show(t, s, cls) { $('title').textContent = t; $('sub').textContent = s || ''; $('msg').className = 'msg ' + (cls || ''); }
  function fail(m) { $('f').hidden = true; show('Enlace no válido', m, ''); $('msg').innerHTML = 'Pídele a tu tienda que te envíe un enlace nuevo por WhatsApp.'; }
  if (token) history.replaceState(null, '', location.pathname);   // el token no queda en el historial
  if (!token) return fail('Falta el código del enlace.');
  fetch('/api/auth/activate/check?t=' + encodeURIComponent(token))
    .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
    .then(function (x) {
      if (!x.ok) return fail(x.d.error || 'Este enlace no es válido o ya venció.');
      show('Activa tu cuenta', 'Tienda: ' + x.d.store + ' · WhatsApp ' + x.d.whatsapp + '. Revisa tus datos y crea tu PIN.');
      $('nm').value = x.d.name; $('em').value = x.d.email; $('ci').value = x.d.city; $('ad').value = x.d.address;
      $('f').hidden = false; $('p1').focus();
    }).catch(function () { fail('No se pudo verificar el enlace. Revisa tu conexión e inténtalo de nuevo.'); });
  $('f').addEventListener('submit', function (e) {
    e.preventDefault();
    if ($('p1').value !== $('p2').value) { $('msg').className = 'msg err'; $('msg').textContent = 'Los dos PIN no coinciden.'; return; }
    $('btn').disabled = true; $('msg').className = 'msg'; $('msg').textContent = 'Activando…';
    fetch('/api/auth/activate/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      token: token, pin: $('p1').value, email: $('em').value, name: $('nm').value, city: $('ci').value, address: $('ad').value }) })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (x) {
        if (!x.ok) { $('btn').disabled = false; $('msg').className = 'msg err'; $('msg').textContent = x.d.error || 'No se pudo activar.'; return; }
        $('f').hidden = true; show('¡Cuenta activada!', 'Ya puedes entrar con tu WhatsApp y tu nuevo PIN.', 'ok');
        $('msg').innerHTML = '<a href="/?login=client">Ir a iniciar sesión</a>';
      }).catch(function () { $('btn').disabled = false; $('msg').className = 'msg err'; $('msg').textContent = 'Sin conexión. Inténtalo de nuevo.'; });
  });
})();
