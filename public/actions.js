// Acciones delegadas para páginas con política estricta (sin onclick="..." en el HTML).
// En el HTML: data-click="nombre" (o data-change / data-input / data-submit / data-keydown / data-focus /
// data-blur / data-mousedown). Datos: data-a1, data-a2… para click; data-<evento>-a1… para los demás eventos
// (así un mismo elemento puede tener varios eventos con datos distintos).
// Cada página registra SOLO las funciones que permite (lista blanca); un nombre no registrado no ejecuta nada.
//   registerActions({ nombre: (el, e) => ... })   → la función recibe el elemento y el evento
//   registerCalls({ nombre: fn })                  → llama fn(dato1, dato2…) con estos datos especiales:
//       @el (el elemento) · @value · @checked · @event · @true · @false · @j:<JSON> (número/booleano)
(function () {
  var ACTIONS = Object.create(null);
  var TYPES = ['click', 'change', 'input', 'submit', 'keydown', 'focus', 'blur', 'mousedown'];
  window.registerActions = function (map) { Object.assign(ACTIONS, map); };

  function argsOf(el, type, e) {
    var pre = type === 'click' ? 'a' : type + 'A', out = [];
    for (var i = 1; el.dataset[pre + i] !== undefined; i++) {
      var v = el.dataset[pre + i];
      if (v === '@el') v = el;
      else if (v === '@value') v = el.value;
      else if (v === '@checked') v = el.checked;
      else if (v === '@event') v = e;
      else if (v === '@true') v = true;
      else if (v === '@false') v = false;
      else if (v.slice(0, 3) === '@j:') { try { v = JSON.parse(v.slice(3)); } catch (_) { /* queda como texto */ } }
      out.push(v);
    }
    return out;
  }
  window.registerCalls = function (map) {
    Object.keys(map).forEach(function (name) {
      var fn = map[name];
      ACTIONS[name] = function (el, e, type) { return fn.apply(el, argsOf(el, type, e)); };
    });
  };

  TYPES.forEach(function (type) {
    // focus y blur no suben por el DOM: se escuchan en la fase de captura
    var capture = type === 'focus' || type === 'blur';
    document.addEventListener(type, function (e) {
      var attr = 'data-' + type;
      var el = e.target && e.target.closest ? e.target.closest('[' + attr + ']') : null;
      // Igual que onclick="...": se ejecuta el del elemento y luego los de sus contenedores,
      // salvo que alguno detenga la propagación.
      while (el) {
        var name = el.getAttribute(attr), fn = ACTIONS[name];
        if (fn) fn(el, e, type); else console.error('Acción desconocida:', name);
        if (capture || e.cancelBubble) break;
        el = el.parentElement && el.parentElement.closest('[' + attr + ']');
      }
    }, capture);
  });
})();
