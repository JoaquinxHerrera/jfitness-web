# Paso 8: consolidación de las pruebas. Resultados

Cierre de la etapa de verificación, del 4 y el 5 de noviembre de 2026. Todo corrió en local, sin servicios externos. Los registros completos están en `.test-logs/corridas/`, que Git no incluye.

## Resumen

- **Roturas de productos: 59 de 59 detectadas.** 57 en la corrida completa del 4/11 y 2 en una repetición manual el 5/11, con `--only`.
- **Roturas de Chrome y seguridad: 26 de 26 detectadas.** 25 en la corrida por defecto y "Nonce fijo" en una repetición manual.
- `test:harness`: 38/38. `test:all`: cuatro corridas completas, la última con 212/212.
- Red: ninguna capa observó conexiones externas (detalle más abajo).
- Base local de trabajo: idéntica antes y después. Coinciden los 27 archivos de `.wrangler/state` en SHA-256. No se abrió `admin/.dev.vars`; su fecha de modificación sigue siendo 31/10/2026 19:09:03.
- No se cambió el código, las pruebas ni los esperados para obtener estos resultados.

## Cómo se clasifica una rotura

Una rotura cuenta como **detectada** solo si se cumplen todas estas condiciones:

- la corrida terminó sola;
- se ejecutaron todas las pruebas;
- fallaron exactamente las pruebas esperadas (`scripts/mutations-expected.json`), ni más ni menos;
- ninguna falla vino de la infraestructura de pruebas;
- ninguna capa vio conexiones externas.

Una falla de arranque deja la rotura como **inválida**: no cuenta como detectada ni como no detectada. Las repeticiones no son automáticas: se hacen a mano y con autorización.

Las roturas de productos corren contra las cuatro partes de pruebas, en este orden: `products`, `product-forms`, `product-status`, `product-rules`. En la tabla, "Fallas por parte" usa ese orden.

## Roturas de productos

Copia sin cambios (control previo): 83 de 83 pruebas pasaron en las dos corridas.

| # | Rotura | Pruebas que fallaron | Fallas por parte | Resultado final tomado de |
|---|---|---|---|---|
| 1 | Sin sesión obligatoria | 6 | 1/1/0/1 | Corrida completa, 4/11 |
| 2 | Sin validar CSRF | 2 | 0/1/0/1 | Corrida completa, 4/11 |
| 3 | Sin validar origen | 2 | 0/1/0/1 | Corrida completa, 4/11 |
| 4 | Sin límite de tamaño | 3 | 1/1/0/0 | Corrida completa, 4/11 |
| 5 | Tramo variable vacío | 1 | 1/0/0/0 | Corrida completa, 4/11 |
| 6 | Rutas en orden inverso | 1 | 0/1/0/0 | Corrida completa, 4/11 |
| 7 | Estado tomado del formulario | 1 | 0/1/0/0 | Corrida completa, 4/11 |
| 8 | Editar reinicia el estado | 2 | 0/1/0/1 | Corrida completa, 4/11 |
| 9 | Editar borra la portada | 1 | 0/1/0/0 | Corrida completa, 4/11 |
| 10 | Editar cambia la moneda | 1 | 0/1/0/0 | Corrida completa, 4/11 |
| 11 | Dirección no queda fija | 1 | 0/1/0/0 | Corrida completa, 4/11 |
| 12 | Dirección vacía al editar | 1 | 0/1/0/0 | Corrida completa, 4/11 |
| 13 | Dirección duplicada aceptada | 2 | 0/1/0/0 | Corrida completa, 4/11 |
| 14 | Dirección choca consigo misma | 7 | 0/1/0/1 | Corrida completa, 4/11 |
| 15 | Formato de dirección sin validar | 2 | 0/1/0/0 | Corrida completa, 4/11 |
| 16 | Precio ambiguo aceptado | 2 | 1/1/0/0 | Corrida completa, 4/11 |
| 17 | Precio cero aceptado | 2 | 1/1/0/0 | Corrida completa, 4/11 |
| 18 | Categoría sin validar | 1 | 0/1/0/0 | Corrida completa, 4/11 |
| 19 | Nombre sin largo máximo | 1 | 0/1/0/0 | Corrida completa, 4/11 |
| 20 | Descripción sin largo máximo | 1 | 0/1/0/0 | Corrida completa, 4/11 |
| 21 | Archivo tratado como texto | 1 | 0/1/0/0 | Corrida completa, 4/11 |
| 22 | Destacado siempre activo | 1 | 0/1/0/0 | Corrida completa, 4/11 |
| 23 | Alta sin auditoría | 1 | 0/1/0/0 | Corrida completa, 4/11 |
| 24 | Edición sin auditoría | 2 | 0/1/0/1 | Corrida completa, 4/11 |
| 25 | Listado incluye archivados | 2 | 1/0/0/0 | Corrida completa, 4/11 |
| 26 | Conteo incluye archivados | 2 | 1/0/0/0 | Corrida completa, 4/11 |
| 27 | Nombre sin escapar en el formulario | 2 | 0/1/0/1 | Corrida completa, 4/11 |
| 28 | Nombre sin escapar en el listado | 1 | 1/0/0/0 | Corrida completa, 4/11 |
| 29 | Descripción sin escapar | 1 | 0/1/0/0 | Corrida completa, 4/11 |
| 30 | Precio sin escapar | 1 | 0/1/0/0 | Corrida completa, 4/11 |
| 31 | Dirección sin escapar | 1 | 0/1/0/0 | Corrida completa, 4/11 |
| 32 | Portada externa en el listado | 1 | 1/0/0/0 | Corrida completa, 4/11 |
| 33 | Despublicar sin condición de estado | 2 | 0/0/1/1 | Corrida completa, 4/11 |
| 34 | Despublicar un archivado | 1 | 0/0/1/0 | Corrida completa, 4/11 |
| 35 | Archivar no despublica | 1 | 0/0/1/0 | Corrida completa, 4/11 |
| 36 | Archivar sin condición | 1 | 0/0/1/0 | Corrida completa, 4/11 |
| 37 | Archivar sin confirmación | 1 | 0/0/1/0 | Corrida completa, 4/11 |
| 38 | Restaurar sin condición | 1 | 0/0/1/0 | Corrida completa, 4/11 |
| 39 | Restaurar no corrige publicado | 1 | 0/0/1/0 | Corrida completa, 4/11 |
| 40 | Restaurar publica | 4 | 0/0/1/1 | Repetición manual, 5/11 |
| 41 | Cambio y registro por separado | 1 | 0/0/0/1 | Corrida completa, 4/11 |
| 42 | Registro aunque no cambie nada | 4 | 0/0/1/1 | Corrida completa, 4/11 |
| 43 | Cambio de estado sin registro | 6 | 0/0/1/1 | Corrida completa, 4/11 |
| 44 | Publicación habilitada | 2 | 0/0/1/0 | Corrida completa, 4/11 |
| 45 | Publicar sin control de estado | 2 | 0/0/1/1 | Corrida completa, 4/11 |
| 46 | Publicar sin portada | 3 | 0/0/1/0 | Corrida completa, 4/11 |
| 47 | Publicar sin descripción | 2 | 0/0/1/0 | Corrida completa, 4/11 |
| 48 | Publicar con precio cero | 1 | 0/0/1/0 | Corrida completa, 4/11 |
| 49 | Publicar sin PDF | 2 | 0/0/1/0 | Corrida completa, 4/11 |
| 50 | Archivado editable | 2 | 0/0/0/1 | Corrida completa, 4/11 |
| 51 | Archivado con formulario editable | 2 | 0/0/0/1 | Corrida completa, 4/11 |
| 52 | Publicado sin precio | 1 | 0/0/0/1 | Corrida completa, 4/11 |
| 53 | Publicado sin descripción | 1 | 0/0/0/1 | Corrida completa, 4/11 |
| 54 | Nombre sin escapar en la confirmación | 1 | 0/0/0/1 | Corrida completa, 4/11 |
| 55 | Tienda muestra archivados | 1 | 0/0/0/1 | Corrida completa, 4/11 |
| 56 | Archivar despublica un borrador | 3 | 0/0/1/1 | Corrida completa, 4/11 |
| 57 | Restaurar despublica un borrador | 2 | 0/0/0/1 | Corrida completa, 4/11 |
| 58 | Listado sin prioridad del archivado | 2 | 1/0/0/0 | Corrida completa, 4/11 |
| 59 | Estado calculado solo con status | 3 | 0/0/1/1 | Repetición manual, 5/11 |

Todas las filas son **detectadas**: en cada una fallaron exactamente las pruebas esperadas y el resto pasó.

Diferencias con la auditoría anterior, todas justificadas:

- Se quitó "Editar desarchiva". El motivo está en el encabezado de `scripts/product-mutations.mjs`.
- "Edición sin auditoría" espera una prueba más: "Un borrador archivado y restaurado vuelve a editarse como borrador". Es la prueba nueva del paso 5 y comprueba el registro de la edición.
- En Chrome se agregó la rotura "Favicon quitado".

## Las dos repeticiones manuales

### "Restaurar publica"

- **Corrida completa (4/11): inválida, FALLA DE ARRANQUE.** product-status y product-rules fallaron como se esperaba. El proceso de pruebas de la parte `products` murió a los 3 ms, en la etapa "verificar puertos libres", antes de informar ninguna prueba. Salió con el código 3221226505 (0xC0000409).
- **Repetición (5/11): detectada.** Fallaron exactamente las 4 pruebas esperadas y pasaron las otras 79. Las cuatro partes arrancaron.
  - "Restaurar no publica y queda registrado"
  - "Un archivado que figure como publicado vuelve despublicado"
  - "Un borrador archivado y restaurado sigue fuera de la tienda"
  - "Un borrador archivado y restaurado vuelve a editarse como borrador"

### "Estado calculado solo con status"

- **Corrida completa (4/11): fallos distintos a los esperados.** Fallaron las 3 esperadas y, además, "Un nombre con HTML se muestra como texto". Esa prueba esperó unos 30 s y la conexión con el Worker local se cortó (`TypeError: fetch failed`, causa `read ECONNRESET`).
- **Repetición (5/11): detectada.** Fallaron exactamente las 3 esperadas y pasaron las otras 80. "Un nombre con HTML se muestra como texto" pasó en 2,8 s.
  - "Un archivado no se edita ni se publica, sea cual sea su status"
  - "Un archivado se muestra solo para lectura, con la opción de restaurar"
  - "Un publicado o un archivado no se publican de nuevo"

## Aclaraciones

### 0xC0000409: causa no identificada, no resuelta

Es un cierre abrupto del proceso Node de pruebas, siempre con el mismo código, que ocurre en distintos momentos del arranque:

- durante el arranque de Wrangler: su registro se corta en "Starting local server…", sin ningún error;
- a los pocos milisegundos de empezar, en "verificar puertos libres".

En ningún caso quedaron eventos en el registro de Windows, informe de errores de Windows ni informe de Node.

| Momento | Fallas | Corridas de partes |
|---|---|---|
| Antes de los cambios de configuración de Wrangler, 3/11 | 1 | unas 240 |
| Antes, laboratorio de arranque | 1 | 100 |
| Después, laboratorio de arranque | 0 | 100 |
| Después, laboratorio con el corredor | 0 | 50 |
| Después, corridas reales del paso 8 | 2 ("Nonce fijo", "Restaurar publica") | unas 300 |

- La red está descartada como causa: falló con la guardia de red activa y con las métricas de Wrangler desactivadas.
- La hipótesis de "salir con un pedido pendiente" no se confirmó: en 40 de 40 salidas forzadas el código fue 1.
- Los cambios de configuración de Wrangler no eliminan la falla.
- Que no aparezca en una repetición no la resuelve.

Lo que sí cambió en el paso 8 es cómo se informa. El corredor la marca como FALLA DE ARRANQUE, con su código de salida, la etapa donde murió y la evidencia disponible, y no la cuenta como resultado. El guardián anota los cierres abruptos. No se investigó más allá de esto, por decisión del 5/11.

### ECONNRESET: un solo caso, causa no determinada

- Ocurrió una sola vez en todo el paso 8: en la parte `products` de "Estado calculado solo con status", el 4/11.
- La rotura cambia cómo se calcula el estado de un producto. La prueba afectada, que el nombre con HTML se muestre como texto, no depende de ese cálculo, y en la repetición pasó.
- Lo más probable es que haya sido un problema del entorno y no un efecto de la rotura. Con un solo caso no se puede confirmar ni saber qué lo causó.
- No se cambiaron los esperados por esto.

## Red

Cada capa informa por separado:

- **Guardia de Node.** 0 intentos bloqueados en todas las suites de las cuatro `test:all` y en las 12 corridas de la repetición.
- **Net-log de Chrome.** 0 conexiones TCP, 0 envíos y 0 nombres externos resueltos. Aparte, sin invalidar la corrida, Chrome hizo dos cosas:
  - conectó entre 28 y 46 sockets UDP a `[2001:4860:4860::8888]:443` sin enviar datos (es su prueba de IPv6);
  - hizo entre 31 y 33 solicitudes internas a accounts.google.com, www.google.com y update.googleapis.com, detenidas en el proxy local con `ERR_PROXY_CONNECTION_FAILED`.
- **Vigilante de Windows (corrida de aceptación).** No observó conexiones externas en 2115 muestras, una cada unos 276 ms. Es un muestreo: no prueba que no haya existido ninguna conexión, no ve destinos UDP y no ve consultas DNS. El script del vigilante, en PowerShell, se usó solo para esta aceptación y quedó fuera del repositorio, en la carpeta temporal de trabajo de la sesión. Esta parte de la verificación no se puede repetir directamente desde el proyecto. La guardia de Node y la revisión del net-log de Chrome sí están en el repositorio y corren en cada `test:all`.

`workerd`, el programa que ejecuta el Worker, no tiene un bloqueo de red propio y la guardia de Node no lo cubre.

## Otras observaciones

- **Avisos de duración**, solo informativos. Las partes product-forms y product-rules pasan del tercio de su límite de 300 s en todas las corridas, con 113 a 161 s. En la `test:all` final del 5/11 también lo pasaron browser, products y product-status. Esa corrida fue entre 30 % y 55 % más lenta que las anteriores, sin cambios de código, y no se sabe por qué.
- **Tiempos de las roturas.** La corrida por defecto tarda unos 20 minutos y la de productos unas 4 h 30 min.
- **Registros de Wrangler.** Quedan 41.880 registros de corridas anteriores en `%APPDATA%\xdg.config\.wrangler\logs`. No se borraron; Wrangler borra solo los de más de 30 días. Las corridas nuevas ya no escriben ahí.

## Registros

- Roturas de productos, corrida completa: `.test-logs/corridas/roturas-C-2026-11-04T19-47-08-989Z/`.
- Repetición de las dos roturas de productos: `.test-logs/corridas/roturas-C-2026-11-05T12-10-50-263Z/`.
- Repetición de "Nonce fijo": `.test-logs/corridas/roturas-C-2026-11-04T19-45-57-527Z/`.
- `test:all` final: `.test-logs/corridas/todas-2026-11-05T11-16-48-288Z/`.
