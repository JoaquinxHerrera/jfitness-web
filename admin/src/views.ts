const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

// Chrome puede restaurar una página de su memoria sin consultar al servidor, incluso con no-store.
// Al restaurarse se recarga: si la sesión se cerró, el servidor redirige al inicio de sesión.
const RELOAD_ON_RESTORE = "addEventListener('pageshow',(event)=>{if(event.persisted)location.reload()})";

const page = (title: string, nonce: string, body: string) => `<!doctype html>
<html lang="es-AR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)} | Panel JFitness</title>
<style nonce="${nonce}">
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:#0D0E10;color:#F3F3F0;font:16px/1.4 system-ui,sans-serif}
main{width:100%;max-width:400px;padding:32px 28px;background:#16181C;border:1px solid #2A2D33;border-radius:18px}
h1{margin:0 0 20px;font-size:24px}
p{margin:0 0 16px;color:#A4A7AE}
label{display:block;margin-bottom:16px;font-size:14px}
input{display:block;width:100%;margin-top:6px;padding:12px;background:#0D0E10;border:1px solid #2A2D33;border-radius:10px;color:#F3F3F0;font:inherit}
input:focus-visible,button:focus-visible{outline:2px solid #C8F23C;outline-offset:2px}
button{width:100%;padding:13px;border:0;border-radius:40px;background:#C8F23C;color:#0D0E10;font:700 16px system-ui,sans-serif;cursor:pointer}
.error{color:#FF9B8A}
</style>
</head>
<body><main>${body}</main><script nonce="${nonce}">${RELOAD_ON_RESTORE}</script></body>
</html>`;

export const loginPage = (nonce: string, csrf: string, message = '') =>
  page(
    'Iniciar sesión',
    nonce,
    `<h1>Panel JFitness</h1>
${message ? `<p class="error" role="alert">${escapeHtml(message)}</p>` : ''}
<form method="post" action="/login">
<input type="hidden" name="csrf" value="${csrf}">
<label>Email<input type="email" name="email" autocomplete="username" required></label>
<label>Contraseña<input type="password" name="password" autocomplete="current-password" required></label>
<button type="submit">Ingresar</button>
</form>`,
  );

export const homePage = (nonce: string, email: string, csrf: string) =>
  page(
    'Inicio',
    nonce,
    `<h1>Panel JFitness</h1>
<p>Sesión iniciada como ${escapeHtml(email)}.</p>
<form method="post" action="/logout">
<input type="hidden" name="csrf" value="${csrf}">
<button type="submit">Cerrar sesión</button>
</form>`,
  );
