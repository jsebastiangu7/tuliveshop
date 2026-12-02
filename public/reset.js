(function () {
  var q = new URLSearchParams(location.search), token = q.get('t') || '', kind = q.get('k') || '';
  var $ = function (id) { return document.getElementById(id); };
  function show(t, s, cls) { $('title').textContent = t; $('sub').textContent = s || ''; $('msg').className = 'msg ' + (cls || ''); }
  function fail(m) { $('f').hidden = true; show('Enlace no válido', m, ''); $('msg').innerHTML = '<a href="/">Volver al inicio</a> y pide un enlace nuevo con «¿Olvidaste…?».'; }
  if (token) history.replaceState(null, '', location.pathname);   // el token no queda en el historial ni en capturas de la barra
  if (!token) return fail('Falta el código del enlace.');
  fetch('/api/auth/reset/check?t=' + encodeURIComponent(token) + '&k=' + encodeURIComponent(kind))
    .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
    .then(function (x) {
      if (!x.ok) return fail(x.d.error || 'Este enlace no es válido o ya venció.');
      kind = x.d.kind;
      var isPin = kind === 'client';
      show(isPin ? 'Crea tu nuevo PIN' : 'Crea tu nueva contraseña', isPin ? 'De 6 a 8 dígitos, solo números.' : 'Mínimo 8 caracteres.');
      $('l1').textContent = isPin ? 'Nuevo PIN' : 'Nueva contraseña';
      if (isPin) { ['s1', 's2'].forEach(function (id) { $(id).type = 'password'; $(id).inputMode = 'numeric'; $(id).maxLength = 8; $(id).pattern = '\\d{6,8}'; }); }
      else { ['s1', 's2'].forEach(function (id) { $(id).minLength = 8; }); }
      $('f').hidden = false; $('s1').focus();
    }).catch(function () { fail('No se pudo verificar el enlace. Revisa tu conexión e inténtalo de nuevo.'); });
  $('f').addEventListener('submit', function (e) {
    e.preventDefault();
    if ($('s1').value !== $('s2').value) { $('msg').className = 'msg err'; $('msg').textContent = 'Las dos claves no coinciden.'; return; }
    $('btn').disabled = true; $('msg').className = 'msg'; $('msg').textContent = 'Guardando…';
    fetch('/api/auth/reset/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: token, secret: $('s1').value }) })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (x) {
        if (!x.ok) { $('btn').disabled = false; $('msg').className = 'msg err'; $('msg').textContent = x.d.error || 'No se pudo guardar.'; return; }
        $('f').hidden = true; show('¡Listo!', kind === 'client' ? 'Tu PIN fue actualizado.' : 'Tu contraseña fue actualizada.', 'ok');
        $('msg').innerHTML = '<a href="/' + (kind === 'client' ? '?login=client' : '') + '">Ir a iniciar sesión</a>';
      }).catch(function () { $('btn').disabled = false; $('msg').className = 'msg err'; $('msg').textContent = 'Sin conexión. Inténtalo de nuevo.'; });
  });
})();
