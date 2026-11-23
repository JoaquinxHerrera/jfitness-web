// Canje del enlace del email (MVP, etapa C): /descargas#<pedido>.<firma>
// La credencial queda solo en esta variable: se borra de la dirección y del historial actual
// (history.replaceState) y se manda por POST a /api/acceso. Nunca se guarda en el navegador.
(function () {
  var credential = location.hash.slice(1);
  if (!credential) return;
  history.replaceState(null, '', location.pathname + location.search);
  var working = document.getElementById('jf-access-working');
  var failed = document.getElementById('jf-access-failed');
  if (working) working.hidden = false;
  var attempts = 0;

  function fail() {
    credential = null;
    if (working) working.hidden = true;
    if (failed) failed.hidden = false;
  }

  // Errores de red o del servidor: hasta 3 reintentos con espera. Credencial inválida: sin reintentos
  function retry() {
    attempts += 1;
    if (attempts > 3) return fail();
    setTimeout(send, 1000 * attempts);
  }

  function send() {
    fetch('/api/acceso', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ credencial: credential }),
    }).then(function (response) {
      if (response.status === 204) {
        credential = null;
        location.reload();
      } else if (response.status >= 500) {
        retry();
      } else {
        fail();
      }
    }, retry);
  }

  send();
})();
