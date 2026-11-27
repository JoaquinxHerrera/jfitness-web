# JFitness Store

Web independiente de JFitness. **Corre solo en local y no está publicada.**

## Cómo verla

```bash
npm install
npm run db:setup   # crea la base local y carga los datos iniciales
npm run dev
```

`npm run db:setup` reemplaza el contenido de la base local por el de `db/seed/`. Productos y categorías solo se agregan si faltan: lo cargado desde el panel no se pisa.

## Panel de administración

Es un Worker separado de la tienda. En desarrollo solo es accesible en `127.0.0.1`, con contraseña. En producción (etapa G) usa el modo `access`, detrás de Cloudflare Access en `admin.jotafitness.com.ar`, sin contraseña: necesita `AUTH_MODE=access`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`, `ADMIN_ACCESS_EMAILS`, `ADMIN_HOST` y `SESSION_SECRET`, y valida el token de Access en cada pedido (docs/MVP-TIENDA.md, sección 8). Desde el panel se ven pedidos, pagos en revisión, avisos fallidos y emails no enviados, y se reenvía o revoca el acceso de un pedido, se bloquean ítems y se restituye un contracargo resuelto a favor.

```bash
npm run db:migrate    # aplica la estructura de la base local
npm run admin:setup   # solo la primera vez, en tu terminal: pide tu email y genera la contraseña
npm run admin:dev
```

Abrí **http://127.0.0.1:4322/login** en Chrome. `localhost` se rechaza a propósito. La contraseña se muestra una sola vez; para generar otra: `npm run admin:setup -- --reset`.

Desde el panel se crean y editan productos, se cambia su estado y se sube su portada: JPEG, PNG o WebP de hasta 2 MB, que se guarda en el depósito local `jfitness-media`. La tienda solo muestra la portada actual de un producto publicado. Una imagen anterior de `public/img/` no cuenta como portada para publicar: hay que subirla desde el panel. También se sube el PDF de cada producto, de hasta 20 MB, al depósito privado local `jfitness-files`: cada subida es una versión nueva que queda como actual, las anteriores se conservan, y solo se descargan desde el panel, con sesión. El PDF viaja tal cual, sin formulario, para que el Worker lo pase al depósito por partes en vez de cargarlo entero en memoria; por eso la subida necesita el script del panel. Un producto con nombre, descripción, portada, precio mayor a cero y PDF actual se publica desde su edición: aparece en el catálogo (`/productos`), en su ficha (`/productos/<dirección>`) y, si está destacado, en Recursos de Inicio. Al despublicarlo o archivarlo deja de verse, junto con su portada. El plan completo está en [docs/ROADMAP.md](docs/ROADMAP.md).

## Compra con Mercado Pago (modo prueba)

Desde la ficha se agrega al carrito (`/carrito`). "Ir a pagar" registra el pedido pendiente y lleva a Checkout Pro.

**Qué hace hoy (etapa A del MVP, [docs/MVP-TIENDA.md](docs/MVP-TIENDA.md)):** al volver de Mercado Pago, la página de retorno consulta el pago a Mercado Pago y lo guarda. El pedido pasa a pagado solo si ese pago es de la cuenta de la tienda, tiene el importe y la moneda del pedido, está aprobado y corresponde a ese pedido; en ese caso se quitan del carrito sus productos. Un pago rechazado o en proceso deja el pedido pendiente y el carrito igual.

**Etapa B1 (en local, sin publicar):**
- **Avisos de Mercado Pago:** la tienda los recibe en `/api/mp/aviso` y exige la firma con la clave secreta `MP_WEBHOOK_SECRET`; sin firma o con una firma inválida, responde 401.
- **Revisión periódica:** un Cron cada 15 minutos en el Worker del panel revisa los pagos en la bandeja, busca los pagos de cada pedido, reverifica los pagos guardados y verifica el cierre de las preferencias.
- **Cron en local:** se dispara a pedido con `wrangler dev --config admin/wrangler.jsonc --test-scheduled` y `GET /__scheduled`. Necesita `MP_ACCESS_TOKEN` y `MP_COLLECTOR_ID` en `admin/.dev.vars`; sin ellos no hace nada.
- **Sin dirección pública:** los avisos reales no llegan hasta la etapa F, con el túnel.

**Etapa C (en local, sin publicar):**
- **Credencial al pagar:** "Ir a pagar" guarda la credencial del pedido en la cookie `__Host-jf_compras`. Con el pago aprobado, el retorno muestra la descarga.
- **Página `/descargas`:** lista lo que el navegador puede descargar y canjea el enlace del email (`/descargas#<credencial>`), que manda la credencial por `POST` a `/api/acceso`.
- **Cada descarga** se valida en el servidor: pedido pagado con un pago vigente, ítem no bloqueado y PDF actual. El archivo sale del depósito privado.
- **Necesita `ACCESS_TOKEN_SECRET`** (al menos 32 bytes al azar) en `.dev.vars`. Sin él, las descargas no están disponibles y el pago funciona igual. Para generarlo: `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
- **Base:** aplicar la migración `0006` con `npm run db:migrate`.

**Qué todavía no hace:**
- Email de acceso (etapas D2.1 y D2.2): al confirmarse un pago, y con reintentos desde el Cron del panel. Necesita las migraciones `0007` y `0008` (`npm run db:migrate`) y `RESEND_API_KEY`, `EMAIL_FROM` y `STORE_URL` en `.dev.vars` y en `admin/.dev.vars`, más el mismo `ACCESS_TOKEN_SECRET` en los dos; sin esa configuración no se manda nada y el pago sigue igual. `/mis-compras` (etapa D2.3) manda los enlaces de todos los pedidos con derecho a descargar de un email, con respuesta idéntica exista o no el email. Probado con Resend simulado y, el 24 de noviembre de 2026, con una recuperación real con el remitente de prueba de Resend (etapa D2.4).
- No tiene panel de pedidos ni de pagos en revisión (etapa E).

Por eso **no se puede publicar** hasta completar las etapas siguientes.

Para probarlo hacen falta cuentas de prueba de Mercado Pago, sin costo:

1. **La aplicación:** con la cuenta real de Mercado Pago, entrar a Mercado Pago Developers → Tus integraciones y usar la aplicación propia de la tienda, **JFitness Store** (Checkout Pro). La misma aplicación sirve para las pruebas (etapa F) y para producción (etapa G); no se usa otra aplicación.
2. **Las credenciales de prueba:** se copian desde la **cuenta real**, en la aplicación → Credenciales → **Prueba**. No hace falta entrar con la cuenta de prueba vendedora: las cuentas de prueba no tienen acceso a las secciones de administración.
   - El Access Token de prueba **también empieza con `APP_USR-`**, igual que el de producción. El prefijo no indica el entorno; lo que importa es de qué sección y de qué aplicación se copió.
   - En la aplicación → Cuentas de prueba están la vendedora y la compradora de prueba. Del User ID de la vendedora sale `MP_COLLECTOR_ID`.
   - **Después de cargarlas, confirmar en el panel** que el token es el de Credenciales → Prueba de JFitness Store y que el User ID de la vendedora coincide con `MP_COLLECTOR_ID`. Ningún script puede comprobar de qué aplicación es un token.
3. Crear `jfitness-store/.dev.vars` (excluido de Git) con:

   ```
   MP_ACCESS_TOKEN=<Access Token de Credenciales → Prueba de JFitness Store>
   MP_COLLECTOR_ID=<User ID de la cuenta de prueba vendedora>
   PUBLIC_SITE_URL=
   ```

   - `MP_COLLECTOR_ID` es el número de la cuenta que cobra; solo dígitos y no es secreto. Sin él, la tienda no inicia pagos ni los confirma.
   - `PUBLIC_SITE_URL` queda vacía mientras la tienda no tenga una dirección pública https: sin ella, Mercado Pago no vuelve solo a la tienda.
   - **Para recibir avisos (etapa F en adelante):** `MP_WEBHOOK_SECRET` es la clave secreta de la aplicación, que se obtiene desde la cuenta real, en la aplicación → Webhooks, al configurar la URL de prueba (`<dirección pública>/api/mp/aviso`). La carga Joaquín en `.dev.vars`; nunca se muestra ni se copia a registros.
   - **Observado en la etapa F (27 de noviembre de 2026):** los pagos hechos así informan `live_mode: true`. No hay documentación oficial que confirme que eso sea normal en las pruebas, así que `live_mode` no se usa para distinguir prueba de producción (ver `docs/MVP-TIENDA.md`, sección 11).
4. Comprobar que el token y `MP_COLLECTOR_ID` son de la misma cuenta: `node scripts/verify-mp-account.mjs` tiene que decir "coinciden". Solo muestra "presente/falta" y "coinciden/NO COINCIDEN", nunca el token. Comprueba la cuenta, no la aplicación: eso se confirma en el panel (paso 2).
5. Aplicar la estructura nueva (`npm run db:migrate`) e iniciar la tienda (`npm run dev`).
6. **Pagar.** En la ventana normal, tocar "Ir a pagar" y copiar la dirección de la pestaña de Mercado Pago. Pegarla en una ventana de incógnito logueada con la **cuenta compradora de prueba** y pagar con las tarjetas de prueba de Mercado Pago: titular `APRO` aprueba, `OTHE` rechaza y `CONT` deja el pago en proceso. Nunca usar una cuenta ni una tarjeta reales.
7. **Abrir el retorno a mano**, porque sin `PUBLIC_SITE_URL` Mercado Pago no vuelve solo:
   - **El número de pedido** sale de la redirección que devuelve la tienda al tocar "Ir a pagar", no de la barra de direcciones (Mercado Pago puede redirigir después). En Chrome: abrir las herramientas para desarrolladores (`F12`) → **Network**, activar **Preserve log**, tocar "Ir a pagar", elegir la petición `carrito` (`POST`, estado `303`) y copiar de **Response Headers** el valor de `location`: `https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=<preferencia>`. Con ese valor: `npx wrangler d1 execute jfitness --local --command "SELECT id, status, total_cents FROM orders WHERE mp_preference_id = '<preferencia>'"`.
     - Tiene que devolver **exactamente una fila**: su `id` es el pedido de ese checkout (el `external_reference` de la preferencia). **Si devuelve cero filas o más de una, el procedimiento se detiene y no se elige ningún pedido.**
     - Que el `init_point` traiga `pref_id` se observó en el sandbox, pero Mercado Pago no lo documenta. Si no aparece, se busca con la dirección completa: `WHERE mp_checkout_url = '<location>'`. También tiene que dar **exactamente una coincidencia**; si no, el procedimiento se detiene.
     - No se toma "el último pedido": puede ser otro.
   - **El número de pago** es el "número de operación" que muestra Mercado Pago. Si no lo muestra (como con `CONT`), hay que buscar el pago por ese número de pedido (`external_reference`) en la API de Mercado Pago. Esa búsqueda necesita el access token, así que no se hace a mano en la terminal: en las pruebas locales **la hace Claude con un script de solo lectura que está fuera del proyecto** (no se agrega al repositorio) y que lee el token en memoria sin mostrarlo ni exponerlo. Desde la etapa F, con una dirección pública, Mercado Pago vuelve solo a la tienda con el número de pago.
   - Si el pago y el pedido no corresponden, la tienda no cambia nada: compara el `external_reference` del pago en Mercado Pago con el pedido de la dirección y muestra el mensaje neutro.
   - Pegar en la barra de direcciones de la **ventana normal**, la que tiene el carrito, una de estas direcciones: `http://localhost:4321/compra/exito?payment_id=<pago>&external_reference=<pedido>` (aprobado), `/compra/error?…` (rechazado) o `/compra/pendiente?…` (en proceso).
   - Cada pedido se consulta a Mercado Pago como máximo una vez cada 10 segundos. Si se recarga antes, se ve el mensaje neutro.

Sin `MP_ACCESS_TOKEN` o sin `MP_COLLECTOR_ID`, "Ir a pagar" avisa que el pago no está disponible y no registra el pedido. El token nunca se escribe en el código ni en los registros.

## Pruebas de seguridad

```bash
npm run build           # la prueba de separación revisa la tienda compilada
npm run test:harness    # corredor, analizador de resultados, guardia de red, límites y limpieza
npm run test:security   # protección del panel contra un Worker real
npm run test:browser    # inicio de sesión, acceso, salida y bloqueos en Chrome real
npm run test:products   # gestión de productos, portadas y PDFs contra un Worker real, en partes con su propio Worker, más dos sin Worker, y la tienda compilada
npm run test:all        # todas con el corredor; correr antes de guardar cambios del panel
npm run test:mutations  # rompe cada protección en una copia temporal y exige que las pruebas lo detecten
```

**Requisitos.** Node 24: las pruebas importan TypeScript sin compilar. `npm install` hecho y `npm run build` antes de correrlas. `test:browser` usa el Chrome instalado; si no lo encuentra, falla con un error, y se puede indicar su ruta con la variable `CHROME_PATH`. Algunas partes son de Windows: el cierre de procesos usa `taskkill`, una prueba bloquea un archivo con PowerShell y, ante una falla de arranque, el corredor lee el registro de eventos de Windows.

**Datos.** Usan datos y secretos temporales propios: no leen `admin/.dev.vars` ni tocan la base local de trabajo. `test:products` regenera `db/seed.sql`, que está excluido de Git y no es la base.

**Red.** Solo `npm install` necesita internet. Durante las pruebas:

- Una guardia (`admin/test/network-guard.mjs`) se carga en cada proceso Node: corredor, pruebas, Wrangler, miniflare y Puppeteer. Rechaza toda conexión y búsqueda de nombres fuera de `127.0.0.1` antes de que salga, y anota el intento.
- Wrangler corre sin métricas, sin el banner (que consulta la última versión publicada) y sin descargar los datos de `request.cf`. npm no busca actualizaciones de sí mismo (`.npmrc`).
- Chrome manda todo lo externo a un proxy local inexistente, sin QUIC y sin resolver nombres. Al cerrarlo se revisa su net-log (`admin/test/network-check.mjs`).
- `workerd`, que ejecuta el Worker, es un programa nativo: la guardia no lo cubre y no tiene un bloqueo propio. El código del panel no hace pedidos salientes.

Con el corredor, un intento bloqueado por la guardia, o un intento TCP, un envío de datos o un nombre externo resuelto en el net-log de Chrome, dejan la suite como `CONEXIÓN EXTERNA` aunque todas sus pruebas pasen. Cada suite informa por separado lo que vio cada capa. Chrome, además, conecta sockets UDP a una dirección externa sin enviar datos (su prueba de IPv6) y hace solicitudes internas a servicios de Google que se detienen en el proxy local: no invalidan la corrida, pero se informan con su cantidad y destino. Las corridas directas (`test:security`, `test:browser`, `test:products`, `test:harness`) también cargan la guardia, pero sin el corredor nadie invalida la corrida: al terminar, cada proceso avisa si bloqueó algo.

**Registros.** Cada corrida deja un registro en `.test-logs/`, excluido de Git, con sus etapas, tiempos y errores completos. El registro de Wrangler del arranque del Worker queda en `wrangler/`, junto al de la suite; los comandos cortos de base de datos no escriben el suyo. Las pruebas no reintentan: si algo falla, falla. Ante un cierre forzado, un guardián cierra el Worker y Chrome, borra los datos temporales y lo anota en el registro de la suite.

**Clasificación.** `test:all` y `test:mutations` usan `scripts/run-tests.mjs`. Ese corredor cierra todo el árbol de procesos al agotarse el límite de 5 minutos por suite. Lee los resultados como eventos de Node (`scripts/test-reporter.mjs`), no del texto de la salida, y clasifica cada corrida como:

- `COMPLETADA`.
- `FALLÓ`.
- `TIEMPO AGOTADO`.
- `SIN EJECUTAR`: faltaron pruebas por correr o alguna quedó cortada.
- `FALLA DE ARRANQUE`: falló una etapa de preparación (puertos, migraciones, Worker, Chrome) o el proceso murió antes de informar una sola prueba. Se informa con su código de salida y la evidencia disponible: registros, informes de Node y eventos de Windows. No se repite sola. Hay una falla intermitente conocida: el proceso Node de pruebas se cierra de golpe al arrancar con el código 0xC0000409, en unas 2 de cada 300 corridas de partes, sin dejar eventos de Windows ni informe de Node. Su causa no está identificada y sigue sin resolverse; ante esa falla, la rotura queda inválida y se repite a mano.
- `CONEXIÓN EXTERNA`.
- `INTERRUPCIÓN DEL SISTEMA`: la computadora se suspendió.

Una rotura solo cuenta como detectada si la corrida terminó sola, ejecutó todas las pruebas y fallaron exactamente las esperadas, por el código y no por un error de la infraestructura de pruebas, y sin nombres de prueba repetidos en juego. Si una parte tarda más de un tercio de su límite, el corredor avisa; el aviso no cambia el resultado. La salida completa, los eventos y los registros de cada corrida quedan en `.test-logs/corridas/`, que no se limpia sola.

**Roturas.** `test:mutations` copia lo necesario a una carpeta temporal fuera del proyecto y nunca escribe en los archivos originales. Sin opciones corre las de Chrome y seguridad, en unos 20 minutos. Las de productos (`scripts/product-mutations.mjs`) corren cada una contra todas las partes de productos y tardan horas: solo con `-- --suite=products`. Opciones:

- `-- --suite=browser|security|products`.
- `-- --only=<nombre>,<nombre>`, para repetir roturas sueltas.
- `-- --dir=<carpeta>`, para correr la copia en otra ubicación fuera del proyecto.
- `-- --record`, que guarda en `esperados.json` qué pruebas fallaron en cada rotura. Esa lista se revisa antes de pasarla a `scripts/mutations-expected.json`.

El resumen queda en `.test-logs/roturas-ultima-corrida.txt`. Una prueba del corredor comprueba que cada rotura de productos aplica sobre el código actual y que sus pruebas esperadas existen.

La ubicación importa: Chrome restauró páginas de su memoria al usar Atrás en copias en `C:`, pero no en `D:`, y no se conoce el motivo. Por eso la defensa de recarga solo se comprueba de verdad en la carpeta temporal por defecto, y hay que correr `test:mutations` sin `--dir`.

Los resultados del paso 8, con sus limitaciones y evidencias, están en [docs/REVISION-PASO-8.md](docs/REVISION-PASO-8.md).

## Estructura

- `src/`: páginas, componentes y estilos. Lee sus datos de la base.
- `migrations/`: estructura de la base de datos D1.
- `admin/`: panel de administración y sus pruebas. Se despliega aparte de la tienda.
- `db/seed/`: datos iniciales. Se usan solo para cargar la base.
- `public/`: archivos públicos. Nunca poner PDF ni originales acá.
- `recursos/`: fotos y logos de trabajo. No se publican.
- `referencia/`: capturas, medidas y textos de Ipanema, solo para consulta.
- `docs/`: requisitos, planes y capturas de revisión.

El proyecto original `jotafitness-web` (Ipanema y Morelia) no se modifica.
