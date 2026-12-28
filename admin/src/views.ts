export const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

// Chrome puede restaurar una página de su memoria sin consultar al servidor, incluso con no-store.
// Al restaurarse se recarga: si la sesión se cerró, el servidor redirige al inicio de sesión.
const RELOAD_ON_RESTORE = "addEventListener('pageshow',(event)=>{if(event.persisted)location.reload()})";

// Subida de un PDF: envía el archivo tal cual, sin formulario, para que el Worker lo pase al depósito
// por partes en vez de leerlo entero. El servidor revisa todo de nuevo; acá solo se evita mandar uno
// que ya se sabe demasiado grande
const UPLOAD_PDF = `document.querySelectorAll('form.pdf-form').forEach((form)=>form.addEventListener('submit',async(event)=>{
event.preventDefault();
const file=form.querySelector('input[type=file]').files[0];
const status=form.querySelector('.pdf-status');
const button=form.querySelector('button');
const show=(text)=>{status.textContent=text};
if(!file)return show('Elegí un PDF.');
if(file.size>${20 * 1024 * 1024})return show('El PDF admite hasta 20 MB.');
button.disabled=true;
show('Subiendo…');
try{
const response=await fetch(form.dataset.action,{method:'POST',headers:{'content-type':file.type||'application/octet-stream','x-csrf-token':form.dataset.csrf,'x-file-name':encodeURIComponent(file.name)},body:file});
const result=await response.json().catch(()=>({}));
if(response.ok&&result.location)return location.assign(result.location);
show(response.status===413?'El PDF admite hasta 20 MB.':result.error||'No se pudo subir el PDF.');
}catch{show('No se pudo subir el PDF. Revisá la conexión y probá de nuevo.')}
button.disabled=false;
}))`;

// El ícono vacío es necesario: sin él Chrome pide /favicon.ico, que redirige a /login y
// reemplaza el token del formulario abierto
const page = (title: string, nonce: string, body: string, header = '') => `<!doctype html>
<html lang="es-AR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title)} | Panel JFitness</title>
<link rel="icon" href="data:,">
<style nonce="${nonce}">
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:#0D0E10;color:#F3F3F0;font:16px/1.4 system-ui,sans-serif}
main{width:100%;max-width:400px;padding:32px 28px;background:#16181C;border:1px solid #2A2D33;border-radius:18px}
h1{margin:0 0 20px;font-size:24px}
p{margin:0 0 16px;color:#A4A7AE}
label{display:block;margin-bottom:16px;font-size:14px}
input,textarea,select{display:block;width:100%;margin-top:6px;padding:12px;background:#0D0E10;border:1px solid #2A2D33;border-radius:10px;color:#F3F3F0;font:inherit}
textarea{resize:vertical}
input[readonly]{color:#A4A7AE}
input:focus-visible,textarea:focus-visible,select:focus-visible,button:focus-visible,a:focus-visible{outline:2px solid #C8F23C;outline-offset:2px}
button{width:100%;padding:13px;border:0;border-radius:40px;background:#C8F23C;color:#0D0E10;font:700 16px system-ui,sans-serif;cursor:pointer}
.error{color:#FF9B8A}
a{color:inherit}
.panel{display:block;padding:0;place-items:normal}
.panel main{max-width:1120px;margin:0 auto;padding:28px 20px 56px;background:none;border:0;border-radius:0}
.bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px 24px;padding:14px 20px;background:#16181C;border-bottom:1px solid #2A2D33}
.brand{font-weight:700}
.bar nav{display:flex;flex-wrap:wrap;gap:8px 18px;flex:1}
.bar nav a{color:#A4A7AE;text-decoration:none}
.bar nav a[aria-current]{color:#F3F3F0;font-weight:600}
.bar form{margin:0}
.bar button{width:auto;padding:8px 16px;background:none;border:1px solid #2A2D33;color:#F3F3F0;font:600 14px system-ui,sans-serif}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px}
.card{display:block;padding:24px;background:#16181C;border:1px solid #2A2D33;border-radius:18px;text-decoration:none}
.card h2{margin:0 0 8px;font-size:20px}
.card p{margin:0}
.card.off{opacity:.6}
.filters{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:20px}
.filters a{padding:7px 14px;border:1px solid #2A2D33;border-radius:40px;color:#A4A7AE;font-size:14px;text-decoration:none}
.filters a[aria-current]{border-color:#C8F23C;color:#F3F3F0}
table{width:100%;border-collapse:collapse}
th{padding:8px 12px;color:#A4A7AE;font-size:13px;font-weight:600;text-align:left}
td{padding:12px;border-top:1px solid #2A2D33;vertical-align:middle}
.cover{display:grid;place-items:center;width:54px;height:72px;overflow:hidden;background:#16181C;border:1px solid #2A2D33;border-radius:6px;color:#A4A7AE;font-size:11px;text-align:center}
.cover img{width:100%;height:100%;object-fit:cover}
.cover.large{width:150px;height:200px;margin-bottom:16px;font-size:13px}
.cover-form button{width:auto;padding:11px 24px}
.files{margin:0 0 16px;padding:0;list-style:none}
.files li{display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;padding:10px 0;border-top:1px solid #2A2D33}
.files span:not(.state){flex-basis:100%;color:#A4A7AE;font-size:14px;overflow-wrap:anywhere}
.files a{color:#C8F23C}
.pdf-form button{width:auto;padding:11px 24px}
.pdf-status{min-height:1.4em;color:#C8F23C}
.state{display:inline-block;padding:3px 10px;border:1px solid #2A2D33;border-radius:40px;font-size:13px;white-space:nowrap}
.state.published{border-color:#C8F23C;color:#C8F23C}
.state.archived{color:#A4A7AE}
.heading{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;margin-bottom:20px}
.heading h1{margin:0}
.funnel-form{display:flex;flex-wrap:wrap;align-items:flex-end;gap:12px;margin-bottom:20px}
.funnel-form button{width:auto;padding:11px 24px}
th.n,td.n{text-align:right;white-space:nowrap}
td.n small,th.n small{color:#A4A7AE;font-weight:400}
.funnel-form label{margin-bottom:0}
table.funnel tfoot th{padding:12px;border-top:1px solid #2A2D33;color:#F3F3F0;font-size:inherit}
/* La tabla del embudo no se apila en celular: se corre de costado dentro de .table-scroll */
@media (max-width:680px){
table.funnel{display:table;min-width:720px}
table.funnel thead{display:table-header-group}
table.funnel tbody{display:table-row-group}
table.funnel tr{display:table-row;padding:0;border:0}
table.funnel td,table.funnel td:first-child{display:table-cell;padding:12px;border-top:1px solid #2A2D33}
}
.button{padding:10px 20px;border-radius:40px;background:#C8F23C;color:#0D0E10;font-weight:700;text-decoration:none}
.saved{color:#C8F23C}
ul.error{margin:0 0 16px;padding-left:20px}
.product-form{max-width:640px}
.product-form small{display:block;margin-top:2px;color:#A4A7AE;font-size:13px}
.product-form button{width:auto;padding:13px 28px}
.check{display:flex;align-items:center;gap:10px}
.check input{width:20px;height:20px;margin:0}
.product-form fieldset{margin:0 0 16px;padding:0;border:0}
.status,.confirm{max-width:640px}
.status{margin-top:32px;padding-top:24px;border-top:1px solid #2A2D33}
.status h2{margin:0 0 12px;font-size:20px}
.actions{display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin-top:16px}
.actions form{margin:0}
.actions button{width:auto;padding:11px 24px}
.actions button:disabled{opacity:.5;cursor:not-allowed}
.button.secondary{background:none;border:1px solid #2A2D33;color:#F3F3F0}
.missing{margin:0 0 4px;padding-left:20px;color:#A4A7AE}
@media (max-width:680px){
thead{display:none}
table,tbody{display:block}
tr{display:grid;grid-template-columns:66px 1fr;gap:2px 12px;padding:14px 0;border-top:1px solid #2A2D33}
td{grid-column:2;padding:0;border:0}
td:first-child{grid-column:1;grid-row:1 / span 4}
table.stack tr{grid-template-columns:1fr}
table.stack td,table.stack td:first-child{grid-column:1;grid-row:auto}
table.stack .wrap-any{overflow-wrap:anywhere}
}
.nowrap{white-space:nowrap}
.wrap-any{overflow-wrap:break-word}
.email-col{max-width:260px;overflow-wrap:break-word}
@media (max-width:680px){.email-col{min-width:0;max-width:none}}
.code{font-weight:600;letter-spacing:.02em}
.state-col{min-width:190px}
.table-scroll{max-width:100%;overflow-x:auto}
@media (max-width:680px){.state-col{min-width:0}}
</style>
</head>
<body${header ? ' class="panel"' : ''}>${header}<main>${body}</main><script nonce="${nonce}">${RELOAD_ON_RESTORE};${UPLOAD_PDF}</script></body>
</html>`;

// Página privada: lleva la barra del panel, con navegación y salida
export const panelPage = (title: string, nonce: string, csrf: string, current: string, body: string) => {
  const link = (href: string, label: string) => `<a href="${href}"${href === current ? ' aria-current="page"' : ''}>${label}</a>`;
  const header = `<header class="bar">
<span class="brand">Panel JFitness</span>
<nav aria-label="Panel">${link('/', 'Inicio')}${link('/products', 'Productos')}${link('/orders', 'Pedidos')}${link('/review', 'Revisión')}${link('/notifications', 'Avisos')}${link('/emails', 'Emails')}${link('/withdrawals', 'Arrepentimientos')}${link('/codes', 'Códigos')}${link('/embudo', 'Embudo')}</nav>
<form method="post" action="/logout">
<input type="hidden" name="csrf" value="${csrf}">
<button type="submit">Cerrar sesión</button>
</form>
</header>`;
  return page(title, nonce, body, header);
};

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

const plural = (count: number, one: string, many: string) => (count === 1 ? `1 ${one}` : `${count} ${many}`);

export const homePage = (nonce: string, email: string, csrf: string, products: number,
  counts: { orders: number; review: number; notifications: number; unsent: number } = { orders: 0, review: 0, notifications: 0, unsent: 0 }) =>
  panelPage(
    'Inicio',
    nonce,
    csrf,
    '/',
    `<h1>Inicio</h1>
<p>Sesión iniciada como ${escapeHtml(email)}.</p>
<div class="cards">
<a class="card" href="/products"><h2>Productos</h2><p>${plural(products, 'producto', 'productos')}</p></a>
<a class="card" href="/orders"><h2>Pedidos</h2><p>${plural(counts.orders, 'pedido', 'pedidos')}</p></a>
<a class="card" href="/review"><h2>Pagos en revisión</h2><p>${plural(counts.review, 'pago', 'pagos')}</p></a>
<a class="card" href="/notifications"><h2>Avisos fallidos</h2><p>${plural(counts.notifications, 'aviso', 'avisos')}</p></a>
<a class="card" href="/emails"><h2>Emails no enviados</h2><p>${plural(counts.unsent, 'email', 'emails')}</p></a>
</div>`,
  );
