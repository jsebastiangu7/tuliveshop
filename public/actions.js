// Acciones delegadas para páginas con política estricta (sin onclick="..." en el HTML).
// En el HTML: data-click="nombre" (o data-change / data-input / data-submit) y datos en data-a1, data-a2…
// Cada página registra SOLO las funciones que permite: registerActions({ nombre: (el, e) => ... }).
// Un nombre que no esté registrado no ejecuta nada (lista blanca).
(function () {
  var ACTIONS = Object.create(null);
  window.registerActions = function (map) { Object.assign(ACTIONS, map); };
  ['click', 'change', 'input', 'submit'].forEach(function (type) {
    document.addEventListener(type, function (e) {
      var el = e.target.closest && e.target.closest('[data-' + type + ']');
      if (!el) return;
      var fn = ACTIONS[el.dataset[type]];
      if (fn) fn(el, e); else console.error('Acción desconocida:', el.dataset[type]);
    });
  });
})();
