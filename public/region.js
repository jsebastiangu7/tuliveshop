// Región de precios de la landing (Colombia / otros países).
// Se carga en <head> ANTES de pintar la página: si la persona aún no eligió región,
// marca <html data-region="pending"> y el CSS oculta el contenido hasta que elija.
// Sin JavaScript (o para buscadores) se muestran los precios de Colombia.
(function () {
  var KEY = 'tls-region';
  var d = document.documentElement;
  // Tema oscuro guardado: se aplica aquí para que el selector no parpadee en claro.
  try { if (localStorage.getItem('tuliveshop-theme') === 'dark') d.classList.add('dark'); } catch (e) {}
  var valid = function (r) { return r === 'co' || r === 'intl'; };
  var r = null;

  // Enlaces de campaña: tuliveshop.com/?region=intl fija la región sin preguntar.
  try {
    var q = new URLSearchParams(location.search).get('region');
    if (valid(q)) { r = q; try { localStorage.setItem(KEY, q); } catch (e) {} }
  } catch (e) {}

  if (!r) { try { r = localStorage.getItem(KEY); } catch (e) {} }
  if (valid(r)) { d.setAttribute('data-region', r); return; }

  // Buscadores y vistas previas de enlaces: sin modal, precios de Colombia.
  if (/bot|crawl|spider|slurp|facebookexternalhit|whatsapp|telegram|lighthouse|preview/i.test(navigator.userAgent || '')) {
    d.setAttribute('data-region', 'co');
    return;
  }

  var tz = '';
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) {}
  d.setAttribute('data-region-suggest', tz === 'America/Bogota' ? 'co' : 'intl');
  d.setAttribute('data-region', 'pending');
})();
