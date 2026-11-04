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

## Pruebas de seguridad

```bash
npm run build           # la prueba de separación revisa la tienda compilada
npm run test:harness    # límites de tiempo, registro, limpieza y clasificación de las corridas
npm run test:security   # protección del panel contra un Worker real
npm run test:browser    # inicio de sesión, acceso, salida y bloqueos en Chrome real
npm run test:products   # gestión de productos contra un Worker real, en cuatro partes con su propio Worker
npm run test:all        # todas con el corredor; correr antes de guardar cambios del panel
npm run test:mutations  # rompe cada protección en una copia temporal y exige que las pruebas lo detecten
```

Usan datos y secretos temporales propios: no leen `admin/.dev.vars`, no tocan la base local de trabajo y no necesitan internet ni servicios externos. `test:browser` usa el Chrome instalado; si no lo encuentra, falla con un error. Se puede indicar su ruta con la variable `CHROME_PATH`.

Cada corrida deja un registro en `.test-logs/`, excluido de Git, con sus etapas, tiempos y errores completos. Las pruebas no reintentan: si algo falla, falla. Ante un cierre forzado, un guardián cierra el Worker y Chrome y borra los datos temporales.

`test:mutations` copia lo necesario a una carpeta temporal fuera del proyecto y nunca escribe en los archivos originales. Tarda unos 20 minutos y su resumen queda en `.test-logs/roturas-ultima-corrida.txt`. Con `-- --record` guarda en `esperados.json` qué pruebas fallaron en cada rotura; esa lista se revisa antes de pasarla a `scripts/mutations-expected.json`. Admite `-- --suite=browser` o `-- --suite=security`, y `-- --dir=<carpeta>` para correr la copia en otra ubicación fuera del proyecto.

`test:all` y `test:mutations` usan `scripts/run-tests.mjs`, que cierra todo el árbol de procesos al agotarse el límite y clasifica cada corrida como `COMPLETADA`, `FALLÓ`, `TIEMPO AGOTADO`, `SIN EJECUTAR` o `INTERRUPCIÓN DEL SISTEMA` (la computadora se suspendió). Una rotura solo cuenta como detectada si la corrida terminó sola, ejecutó todas las pruebas y fallaron exactamente las esperadas. No hay reintentos. La salida completa y los registros de cada corrida quedan en `.test-logs/corridas/`, que no se limpia sola.

La ubicación importa: Chrome restauró páginas de su memoria al usar Atrás en copias en `C:`, pero no en `D:`, y no se conoce el motivo. Por eso la defensa de recarga solo se comprueba de verdad en la carpeta temporal por defecto, y hay que correr `test:mutations` sin `--dir`.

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
