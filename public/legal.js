var MAP = { terminos: 'terms', privacidad: 'privacy', datos: 'data' }, cur = MAP[location.hash.slice(1)] || 'terms';
function render() {
  var lang = document.getElementById('lang').value;
  document.getElementById('doc').innerHTML = (window.LEGAL_DOCS[cur] || window.LEGAL_DOCS.terms)[lang];
  Object.keys(MAP).forEach(function (k) { document.getElementById('t-' + k).classList.toggle('on', MAP[k] === cur); });
  document.documentElement.lang = lang === 'en' ? 'en' : 'es-419';
}
function show(k) { cur = k; var h = Object.keys(MAP).find(function (x) { return MAP[x] === k; }); history.replaceState(null, '', '#' + h); render(); window.scrollTo(0, 0); }
window.addEventListener('hashchange', function () { cur = MAP[location.hash.slice(1)] || cur; render(); });
document.querySelectorAll('[data-doc]').forEach(function (b) { b.addEventListener('click', function () { show(b.dataset.doc); }); });
document.getElementById('lang').addEventListener('change', render);
render();
