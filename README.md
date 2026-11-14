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

Es un Worker separado de la tienda, solo accesible en `127.0.0.1`.

```bash
npm run db:migrate    # aplica la estructura de la base local
npm run admin:setup   # solo la primera vez, en tu terminal: pide tu email y genera la contraseña
npm run admin:dev
```

Abrí **http://127.0.0.1:4322/login** en Chrome. `localhost` se rechaza a propósito. La contraseña se muestra una sola vez; para generar otra: `npm run admin:setup -- --reset`.

Desde el panel se crean y editan productos, se cambia su estado y se sube su portada: JPEG, PNG o WebP de hasta 2 MB, que se guarda en el depósito local `jfitness-media`. La tienda solo muestra la portada actual de un producto publicado. Una imagen anterior de `public/img/` no cuenta como portada para publicar: hay que subirla desde el panel. También se sube el PDF de cada producto, de hasta 20 MB, al depósito privado local `jfitness-files`: cada subida es una versión nueva que queda como actual, las anteriores se conservan, y solo se descargan desde el panel, con sesión. El PDF viaja tal cual, sin formulario, para que el Worker lo pase al depósito por partes en vez de cargarlo entero en memoria; por eso la subida necesita el script del panel. Un producto con nombre, descripción, portada, precio mayor a cero y PDF actual se publica desde su edición: aparece en el catálogo (`/productos`), en su ficha (`/productos/<dirección>`) y, si está destacado, en Recursos de Inicio. Al despublicarlo o archivarlo deja de verse, junto con su portada. El plan completo está en [docs/ROADMAP.md](docs/ROADMAP.md).

## Compra con Mercado Pago (modo prueba)

Desde la ficha se agrega al carrito (`/carrito`). "Ir a pagar" registra el pedido pendiente y lleva a Checkout Pro. El pago todavía no se confirma en la tienda (paso 12): el pedido queda pendiente y el carrito se conserva.

Para probarlo hacen falta cuentas de prueba de Mercado Pago, sin costo:

1. En Mercado Pago Developers, crear una aplicación de Checkout Pro y, dentro de ella, dos cuentas de prueba: una vendedora y una compradora.
2. Logueado con la cuenta de prueba vendedora, copiar el Access Token de sus credenciales de producción (empieza con `APP_USR-`).
3. Crear `jfitness-store/.dev.vars` (excluido de Git) con:

   ```
   MP_ACCESS_TOKEN=<token de la cuenta de prueba vendedora>
   PUBLIC_SITE_URL=
   ```

   `PUBLIC_SITE_URL` queda vacía mientras la tienda no tenga una dirección pública https: sin ella, Mercado Pago no vuelve solo a la tienda.
4. Aplicar la estructura nueva (`npm run db:migrate`) y pagar en una ventana de incógnito logueada con la cuenta compradora, con las tarjetas de prueba de Mercado Pago (titular `APRO` aprueba, `OTHE` rechaza, `CONT` deja pendiente).

Sin `MP_ACCESS_TOKEN`, "Ir a pagar" avisa que el pago no está disponible y no registra el pedido. El token nunca se escribe en el código ni en los registros.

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
