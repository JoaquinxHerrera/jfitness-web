# MVP de JFitness Store: vender y entregar productos digitales

Alcance aprobado por Joaquín el 14 de noviembre de 2026 y cerrado el 15 de noviembre de 2026, para publicar la tienda lo antes posible. Reemplaza, para el lanzamiento, al diseño ampliado del paso 12 ([docs/DISENO-PASO-12-AMPLIADO.md](DISENO-PASO-12-AMPLIADO.md)), que queda pospuesto como referencia.

Es un documento de diseño. **Estado al 17 de noviembre de 2026:** la etapa A (confirmación de pagos desde el retorno) está implementada y probada en local, con pruebas automáticas y una prueba de punta a punta en el sandbox de Mercado Pago (sección 11), pendiente de cierre formal. **Al 18 de noviembre**, la etapa B1 (avisos firmados y Cron de reconciliación) está implementada con pruebas locales, y su prueba local contra el sandbox se hizo el 18 y el 19 de noviembre (sección 11); falta la etapa B2 (CPU real). **Al 19 de noviembre**, la etapa C (acceso y descargas, sin `/mis-compras`, que pasó a D) está implementada con pruebas locales y la migración `0006` aplicada en local; **al 21 de noviembre**, su prueba manual con el secreto real está completada (sección 11). **Las etapas D a G no están implementadas:** no hay email, `/mis-compras`, panel de pedidos ni verificaciones de producción. La etapa A sola **no habilita publicar la tienda**. Cada etapa (A a G, sección 13) se implementa con su propia aprobación. Ninguna etapa publica la tienda ni genera costos sin autorización.

## 1. Objetivo

El comprador elige productos, paga con Mercado Pago, el servidor verifica el pago y el comprador descarga el archivo en el momento y recibe el enlace por email. Puede volver a descargar sin pagar de nuevo. Un pedido tiene acceso mientras tenga al menos un pago vigente (sección 3): si no le queda ninguno, el acceso se suspende durante una disputa y se revoca con una devolución total o un contracargo. La única excepción es el contracargo con una restitución manual registrada mediante la acción específica del panel, con un motivo y una referencia a la evidencia verificada (sección 8): ese pago vuelve a contar como vigente, y el pedido recupera el acceso, mientras Mercado Pago no informe ningún cambio en su estado o detalle.

**Seguridad obligatoria:** verificación real con Mercado Pago, aviso idempotente, reconciliación de avisos perdidos, sin entregas duplicadas, sin acceso para un pedido que no tenga ningún pago vigente (solo pagos pendientes, rechazados, en disputa, con contracargo sin restitución registrada, devueltos o no verificados), trazabilidad financiera, archivos privados, recuperación ante fallos de email o descarga, y tratamiento de devoluciones totales y contracargos.

**Fuera del MVP** (sección 14): gestión avanzada de pedidos e incidencias, decisiones manuales de acceso en general (la única excepción es la restitución por contracargo de la sección 8), validación o asignación manual de pagos, detección avanzada de compras repetidas, devoluciones parciales automatizadas y paneles que no hagan falta para vender y entregar.

## 2. Arquitectura

```
Comprador ─► Tienda (Worker de Astro, ya existe)
              catálogo · carrito · "Ir a pagar" (pedido + preferencia, pasos 10 y 11)
              + cookie __Host-jf_compras con las credenciales de acceso de los pedidos
              + /compra/exito|pendiente|error: verifica el pago en el momento
              + /descargas: lista y descarga con la cookie; canjea el enlace del email (#fragmento)
              + /api/acceso: canje del enlace por la cookie (POST)
              + /mis-compras: reenvía el acceso al email del pedido
              + /api/mp/aviso: firma → bandeja → confirmación
                     │
                     ▼
              D1: orders · order_items · payments · payment_events · payment_notifications · recovery_requests
                     ▲
Panel (Worker aparte, ya existe, detrás de Cloudflare Access)
              productos y PDF (ya existe)
              + pedidos · pagos en revisión · avisos fallidos · emails no enviados · reenviar acceso
              + restituir acceso por contracargo resuelto a favor (única acción manual de acceso)
              + Cron cada 15 minutos, por unidades: bandeja, búsquedas, cierres, reverificaciones y emails
```

Se reutiliza: el pedido idempotente y atómico ([src/lib/orders.ts](../src/lib/orders.ts)), la preferencia de Checkout Pro ([src/lib/mercadopago.ts](../src/lib/mercadopago.ts)), carrito, catálogo y retornos, `order_items` (`download_count`, `blocked`), `orders.email_status`, `product_files` con versiones (se entrega siempre la actual, requisito 11), el panel con sesión, CSRF y auditoría, el simulador de Mercado Pago de las pruebas y el túnel de `cloudflared`.

## 3. Confirmación de pagos

Una sola función, usada por el aviso, la bandeja, el retorno y el Cron:

1. `getPayment(id)` con el token de la tienda. Nunca se usan datos del aviso ni del resumen de una búsqueda.
2. **Solo se guardan pagos de pedidos de la tienda:** si el `external_reference` no es un pedido, el pago **no se importa**; queda una fila mínima en `payment_events` (`order_id` en `NULL`, nunca `''`: número de pago, estado, importe, moneda, referencia, fecha y motivo, sin datos del pagador) para investigarlo en Mercado Pago. Las preferencias llevan `notification_url`, así Mercado Pago avisa solo de los pagos de esas preferencias; no se configura el aviso general de la cuenta ni se barre la cuenta completa.
3. **Validación:** la cuenta (`collector_id`) es la de la tienda y el importe y la moneda coinciden con el pedido. El resultado queda en `payments.valid`. Un pago que no pasa la validación se guarda igual, con `needs_review`, y **no cuenta para nada**.
   - **Cuenta de la tienda:** se configura en `MP_COLLECTOR_ID` (solo dígitos; no es secreta). No se deduce del formato del access token, que Mercado Pago no documenta. Sin esa variable la tienda no inicia pagos ni los confirma.
   - **Que la variable corresponda al token** se comprueba con `scripts/verify-mp-account.mjs`, que consulta `GET /users/me` (solo lectura) e informa solo si coinciden, sin mostrar el token ni los números. Esa consulta no se usa al confirmar pagos, porque sumaría una llamada a cada confirmación. `GET /users/me` no aparece en la referencia oficial de Mercado Pago: lo usa su SDK oficial de Python y respondió en el sandbox el 15 de noviembre de 2026. Si dejara de responder, el número de la cuenta se compara a mano con el que muestra el panel de Mercado Pago en los datos de la aplicación. La comprobación con las credenciales de producción es **obligatoria antes de publicar** (etapa G).
4. En un solo batch: se guarda o actualiza el pago (una consulta más vieja nunca pisa una más nueva, por `mp_updated_at`), se agrega un evento en `payment_events` si algo cambió y se recalcula el pedido.

### Estado del pedido

Un pago es **vigente** si es válido y está `approved` (aunque tenga una devolución parcial), o si es un `charged_back` con una restitución aplicable (sección 8). El estado se calcula solo con los pagos válidos, en este orden:

1. Alguno vigente → `paid`, **con acceso**.
2. Si no, alguno `in_mediation` → `disputed`, **sin acceso**.
3. Si no, alguno `charged_back` → `charged_back`, sin acceso.
4. Si no, alguno `refunded` → `refunded`, sin acceso.
5. Si no → `pending`, sin acceso.

El acceso depende de que el pedido esté `paid` y de que el ítem no esté bloqueado; nada más. Si una disputa se resuelve a favor, el pago vuelve a `approved` y el acceso vuelve al recalcular. Un pedido con otro pago vigente conserva el acceso aunque uno esté en disputa o con contracargo.

**Contracargos, regla conservadora:** cualquier `charged_back`, con cualquier detalle, deja el pago sin acceso. El acceso vuelve automáticamente solo si el pago cambia de estado a `approved`. La documentación de la Payments API para Argentina ([consulta de pagos](https://www.mercadopago.com.ar/developers/es/docs/checkout-api-payments/response-handling/query-results)) describe `settled` como "El dinero fue retenido luego de un proceso de contracargo" y `reimbursed` como "El dinero fue devuelto luego de un proceso de contracargo", sin decir a quién; la API de contracargos ([obtener contracargo](https://www.mercadopago.com.ar/developers/es/reference/online-payments/checkout-pro-preferences/chargebacks/get-chargeback/get)) no documenta ningún campo que indique quién ganó, y no hay una forma documentada de simular un contracargo en el sandbox. Un cambio de detalle solo marca `needs_review` ("contracargo con resolución por confirmar"); la restitución es manual y con evidencia (sección 8).

Una devolución parcial, una disputa, un contracargo o un pago no válido marcan `needs_review` en el pago. El efectivo (`ticket`, `atm`) queda excluido de la preferencia.

### Revisión independiente del acceso

`needs_review` es solo una marca para que alguien mire el caso en el panel. **Nunca se consulta para decidir el acceso**: el acceso depende únicamente del estado del pedido (calculado con los pagos válidos) y de que el ítem no esté bloqueado. Una prueba lo verifica.

- **Compra repetida:** si el mismo email paga dos pedidos con el mismo producto, **los dos pedidos tienen acceso** y el segundo pago queda con `needs_review` ("posible compra repetida") para ofrecer un reembolso. Los dos cobros existieron y cada uno corresponde a un pedido real; negar el acceso a un pedido pagado es peor que entregar dos veces el mismo archivo. Si se reembolsa uno, ese pedido pasa a `refunded` y el otro conserva el acceso.
- **Dos pagos aprobados en el mismo pedido:** el pedido queda `paid` una vez y el segundo pago queda con `needs_review` ("cobro duplicado"). Reembolsarlo no revoca el acceso, porque queda el primero.

## 4. Avisos y bandeja

La bandeja (`payment_notifications`) es la cola de **pagos por consultar**, con dos orígenes: los avisos de Mercado Pago y los pagos nuevos que encuentra una búsqueda (sección 5). Cada entrada tiene un id único (el del aviso, o `busqueda:<número de pago>`), así nada se duplica.

1. Llega el aviso a `/api/mp/aviso` y se verifica la firma (`x-signature`). Si no es válida: 401 y no se guarda.
2. Se guarda en la bandeja (`INSERT … ON CONFLICT DO NOTHING`) con una reserva corta para esta petición (`lease_run` y `next_check_at` a 5 minutos), así el Cron no la toma mientras se procesa.
3. Se procesa con la función de confirmación. Si sale bien: `processed_at` y 200. Si falla: suma un intento (`attempts` es acumulativo y nunca baja), guarda `last_error` y responde **500**, así Mercado Pago también reintenta.
4. Si la base no responde ni para guardar el aviso: 500; quedan el reenvío de Mercado Pago y la reconciliación.
5. El Cron reprocesa lo que siga sin procesar, sin máximo y sin descartar nada. Con 3 intentos o más aparece en el panel, hasta que se procesa.

La firma es una defensa adicional: aunque un aviso falso pasara, la confirmación siempre consulta el pago a Mercado Pago. **No verificado:** si los avisos de `notification_url` llegan firmados (se comprueba en la etapa F). **Decisión de la etapa B (18 de noviembre):** la firma es obligatoria; un aviso sin firma o con firma inválida responde 401 y no se guarda. No hay vía para avisos sin firma: si en la etapa F se comprueba que llegan así, se decide entonces. Mientras tanto, la búsqueda del Cron encuentra igual los pagos de cada pedido.

**Implementado en la etapa B1:** [src/lib/notifications.ts](../src/lib/notifications.ts) y la ruta `/api/mp/aviso`. Solo se aceptan avisos de pagos (`type=payment`), con el mismo número de pago en la dirección y en el cuerpo. La clave secreta va en `MP_WEBHOOK_SECRET`; sin ella, todo aviso responde 401. Un aviso que falla libera su reserva, así el reintento de Mercado Pago lo vuelve a procesar enseguida; uno reservado por el Cron responde 200 y lo termina el Cron.

## 5. Reconciliación

### Unidades de trabajo

El Cron no procesa "operaciones" de tamaño variable: procesa **unidades de 3 llamadas como máximo** (cada `fetch` y cada llamada a D1 cuenta como una):

| Unidad | Llamadas | Qué guarda al terminar |
|---|---|---|
| Una página de búsqueda de pagos de un pedido | Consulta a Mercado Pago + batch | Los números de pago nuevos, en la bandeja con origen `busqueda`; la posición de la próxima página, o el próximo `next_check_at` si era la última |
| Un pago de la bandeja (aviso o búsqueda) | `getPayment` + batch; si el batch falla, anotar el intento | Pago, evento y pedido recalculado, o el intento fallido |
| Reverificar un pago guardado | `getPayment` + batch | Pago, evento si cambió, pedido recalculado y su próximo `next_check_at` |
| Verificar el cierre de una preferencia | `GET` de la preferencia + actualización | `preference_closed_verified_at`, o el próximo intento |
| Buscar la preferencia de un pedido sin preferencia guardada | Búsqueda de preferencias + actualización | La preferencia encontrada, o el próximo intento |
| Email de acceso | Tomar el envío + proveedor + resultado | El estado del email (sección 7) |

Una búsqueda no consulta los pagos que encuentra: los deja en la bandeja y cada uno es una unidad aparte. Los pagos ya guardados tampoco se vuelven a consultar desde una búsqueda; tienen su propio `next_check_at`. La búsqueda ordena por fecha de creación ascendente, así un pago nuevo queda al final y no desplaza las páginas ya leídas; el tamaño de página es el máximo que acepte Mercado Pago: **1000**, observado en el sandbox el 18 de noviembre (con 1001 responde 500; no figura en la documentación).

### Reservas, concurrencia y cortes

- **La reserva se guarda en D1 antes de empezar cualquier unidad.** La primera llamada de cada corrida es un batch que toma el trabajo vencido de forma atómica: `UPDATE … SET next_check_at = ahora + 30 min, lease_run = <id de la corrida> WHERE <vencido> … RETURNING`. Cada sentencia de D1 es atómica, así que dos corridas no pueden tomar el mismo ítem: la segunda ya no lo ve vencido.
- **Cada escritura exige que la reserva siga siendo de esa corrida** (`lease_run`). Si una corrida se demoró, su reserva venció y otra tomó el ítem, la escritura de la primera no tiene efecto.
- **Al terminar, la corrida libera lo que reservó y no llegó a procesar** (dentro del batch que registra la corrida), así no espera los 30 minutos.
- **Cómo quedó en la etapa B1** ([src/lib/reconcile.ts](../src/lib/reconcile.ts)):
  - **Sin tabla de corridas:** el batch final solo libera, y el resumen de cada corrida va a los registros del Worker, sin datos personales ni tokens.
  - **Guardar un pago no exige la reserva:** es idempotente por `mp_updated_at` y `ON CONFLICT`. Sí la exigen las escrituras de agenda: `next_check_at`, `search_offset`, procesado y liberación.
  - **Lo agendado como nulo cuenta como vencido**: los pedidos y pagos anteriores a la etapa B entran en la primera corrida. "No se vuelve a consultar" se guarda como una fecha lejana (`9999-12-31`).
  - **La reserva toma solo lo que la corrida puede procesar** con su presupuesto. El Cron corre en el Worker del panel e importa la confirmación de la tienda, sin duplicarla.
- **Corte después de una llamada externa y antes de guardar su resultado:** todas las llamadas del Cron a Mercado Pago son de lectura; si se corta, se pierde solo esa lectura y la unidad se repite cuando vence la reserva. Un intento cortado no se cuenta en `attempts` (queda en los registros del Worker). La única llamada externa que escribe es el envío del email: se protege con una clave de idempotencia ante el proveedor (sección 7).
- **Ningún estado queda a medias:** cada unidad termina con un único batch, que es atómico.
- **Duplicados inofensivos:** aunque una unidad se repita, guardar un pago es idempotente (guarda de `mp_updated_at`, `ON CONFLICT`) y un evento solo se agrega si algo cambió.

### Controles antes de cada llamada

- **Presupuesto:** una unidad solo empieza si quedan subrequests para todas sus llamadas. Un contador envuelve todas las llamadas a Mercado Pago, al proveedor de email y a D1, y nunca deja pasar de 47 por corrida (sección 9).
- **Tiempo:** una unidad solo empieza antes de la hora límite de la corrida, 10 minutos desde su inicio.
- **Timeouts por llamada:** 10 segundos en Mercado Pago y en el proveedor de email, con `AbortSignal.timeout` (hoy solo existe para crear preferencias, en [src/lib/mercadopago.ts](../src/lib/mercadopago.ts); las llamadas nuevas lo usan igual). D1 tiene el límite de 30 segundos que documenta Cloudflare.

Si esos límites se cumplen, una unidad dura como máximo 70 segundos y una corrida termina antes de 11 minutos y 10 segundos, dentro de los 15 minutos que permite Cloudflare. **No es una garantía**: si Cloudflare corta la corrida, no queda nada a medias y la siguiente retoma.

### Pedidos con preferencia: una sola secuencia

Se cuenta desde la creación del pedido (t0). La preferencia vence en V = t0 + 24 horas (paso 11). En el sandbox se observó que una preferencia vencida rechaza pagos nuevos, también en pestañas abiertas antes (diseño ampliado, sección 3). La secuencia aplica a todo pedido con preferencia, **esté pendiente o pagado**: un pedido pagado puede recibir un segundo pago mientras su preferencia siga abierta, y ese pago se guarda con `needs_review` ("cobro duplicado") sin afectar el acceso.

| Tramo | Búsqueda de pagos | Verificación del cierre |
|---|---|---|
| t0 → V | Cada 15 minutos | — |
| V → V + 24 horas | Cada 15 minutos | En cada corrida, hasta verificarlo |
| V + 24 horas → día 7 | Cada 6 horas | Cada 6 horas, si falta |
| Día 7 → V + 30 días | Diaria | Diaria, si falta |
| Desde V + 30 días, con **cierre verificado** en la fecha C | Diaria hasta C + 30 días; después termina | — |
| Desde V + 30 días, **sin cierre verificado** | Semanal, **sin fin** | Semanal |

- **Cierre verificado:** `GET /checkout/preferences/{id}` confirma `expires: true` y una `expiration_date_to` ya pasada; se guarda `preference_closed_verified_at`.
- **Pedido sin preferencia guardada** (la creación falló o no respondió a tiempo, pero Mercado Pago pudo haberla creado): se busca la preferencia por `external_reference` para verificar su cierre. La búsqueda funciona: se verificó en el sandbox el 18 de noviembre. La preferencia encontrada se usa solo para el cierre y **nunca se guarda en el pedido**, así el checkout no cambia. Mientras no se verifique el cierre, la secuencia sigue sin fin.
- **Riesgo que queda:** un pago creado antes del vencimiento que no aparezca en la búsqueda durante 30 días después del cierre verificado. Mercado Pago no publica un tiempo máximo para que un pago aparezca en la búsqueda; en el sandbox tardaron unos 5 segundos. Lo cubren también los avisos y la bandeja.

### Pagos guardados según su estado

| Estado | Reverificación con `getPayment` | Hasta cuándo |
|---|---|---|
| `pending`, `in_process`, `authorized`, `in_mediation` | Cada 15 minutos las primeras 48 horas; después cada hora | Hasta que cambie de estado |
| `approved` | Diaria hasta los 30 días de aprobado; semanal hasta los 180; mensual hasta los 13 meses | 13 meses desde la aprobación |
| `charged_back` con detalle `in_process` | Semanal | **Sin fin**, mientras siga abierto |
| `charged_back` con otro detalle | Mensual | 13 meses desde el contracargo |
| `refunded`, `rejected`, `cancelled` | No se vuelve a consultar | — |

**Estos plazos son decisiones operativas, no garantías.** Mercado Pago no publica un plazo después del cual ya no pueda haber devoluciones ni contracargos; su documentación indica que la resolución de un contracargo "puede tardar hasta 6 meses, dependiendo de la marca de la tarjeta" ([gestionar contracargos](https://www.mercadopago.com.br/developers/es/docs/checkout-pro/chargebacks/manage), Brasil; no se encontró el equivalente para Argentina ni el plazo que tiene el comprador para iniciarlo). Después de los plazos de la tabla, un cambio **solo se detecta si llega su aviso**; si el aviso se pierde, el pedido queda como estaba (con acceso si estaba pagado, sin acceso si tenía un contracargo). Es un riesgo aceptado para el lanzamiento (sección 15).

## 6. Acceso y descarga

### Credencial: un HMAC por pedido

La credencial de acceso de un pedido es `<pedido>.<firma>`, con `firma = HMAC-SHA256(ACCESS_TOKEN_SECRET, "jf-acceso:v1:" + pedido + ":" + access_version)` completa (256 bits, en base64url, sin recortar). No se guarda en la base: se recalcula para verificarla.

- **Vinculada al pedido y a su versión:** la firma de un pedido no sirve para otro, y la de una versión vieja no sirve después de incrementar `access_version`. El prefijo `jf-acceso:v1:` separa este uso de cualquier otro del secreto y permite cambiar el esquema.
- **Comparación segura:** antes de comparar se verifica el formato (pedido de 32 caracteres hexadecimales, firma de 43 caracteres base64url); la comparación usa `crypto.subtle.timingSafeEqual` del runtime de Workers sobre buffers del mismo largo. **Cambio de la etapa C:** `timingSafeEqual` es una extensión propia de Cloudflare, no del estándar Web Crypto, y no existe en Node, donde corren las pruebas. Se usa una comparación propia, `constantTimeEqual`: los 32 bytes de la firma decodificada se recorren completos acumulando con XOR y OR, sin salir antes y sin `===`. Además se exige la forma canónica de la firma: 43 caracteres tienen 2 bits de relleno al final.
- **Secreto:** al menos 32 bytes de un generador criptográfico (por ejemplo `openssl rand -base64 32`), solo en `.dev.vars` y en los secretos de Wrangler; nunca en el repositorio, la base ni los registros. Si al arrancar mide menos de 32 bytes, se rechazan las descargas.
- **Invalidación:** incrementar `access_version` invalida las credenciales de un pedido (la columna se crea en el MVP; el botón del panel puede esperar); cambiar el secreto invalida todas, y los compradores las recuperan con `/mis-compras`.
- **Reenviar** el email o usar `/mis-compras` manda la misma credencial: no crea accesos nuevos ni invalida el existente.

### Cookie `__Host-jf_compras`: el servidor no confía en ella

La cookie guarda hasta 10 credenciales `<pedido>.<firma>`, en el orden en que se agregaron (unos 800 bytes, lejos del límite de 4 KB de una cookie). Es un llavero, no una sesión, y el navegador puede alterarla; por eso no da acceso por sí misma.

- **Más de 10 pedidos:** al agregar una credencial con la cookie llena, primero se descartan las entradas inválidas y, si sigue llena, la agregada hace más tiempo. La que se está agregando nunca se descarta. **Descartar una credencial de la cookie no quita ninguna compra:** el pedido sigue pagado en la base y su credencial se puede recalcular, así que el enlace del email de ese pedido sigue funcionando (al abrirlo, vuelve a entrar en la cookie) y `/mis-compras` envía en un solo email los enlaces de **todos** los pedidos pagados de ese email, sin límite de cantidad. Cuando la cookie está llena, `/descargas` lo indica: "Este navegador recuerda tus últimos 10 pedidos. Para los anteriores, abrí el enlace del email o pedilo en Mis compras".

- **Atributos:** `Secure`, `Path=/`, sin `Domain`, `HttpOnly`, `SameSite=Lax` y duración de 180 días. Los tres primeros son los requisitos del prefijo `__Host-`: el navegador rechaza la cookie si falta alguno, y sin `Domain` ningún subdominio puede pisarla. `Lax` y no `Strict`, porque tiene que llegar en la vuelta desde Mercado Pago y al abrir un enlace desde el cliente de email, que son navegaciones desde otro sitio.
- **En cada petición** el servidor revisa el formato (largo máximo, cantidad de entradas, expresión regular), recalcula el HMAC de cada entrada con la `access_version` actual de la base y descarta las que no coinciden. Agregar un pedido a mano no sirve sin su firma; quitar uno solo le saca el acceso a ese navegador. Si hay entradas inválidas, se reescribe la cookie sin ellas.
- **El acceso lo decide la base, en cada descarga:** pedido `paid` y ítem no bloqueado. La validación es exclusivamente del servidor.
- La cookie se agrega al tocar "Ir a pagar" (la respuesta a ese `POST`, que ya tiene la protección de origen de Astro) y al canjear el enlace del email.

### Enlace del email: fragmento canjeado por la cookie

El email lleva `https://<tienda>/descargas#<pedido>.<firma>`. El fragmento nunca se envía al servidor ni aparece en el `Referer`, así que no queda en los registros de Cloudflare (Workers Logs registra el método y la URL de cada petición) ni llega a terceros.

1. La página `/descargas` (sin recursos externos) ejecuta un script propio que guarda la credencial **solo en una variable**, **borra el fragmento** con `history.replaceState` y la envía por `POST` a `/api/acceso`.
2. `/api/acceso` acepta solo `POST`, con `Content-Type: application/json` y `Origin` igual al de la tienda (un formulario de otro sitio no puede mandar JSON sin una consulta previa de CORS, que no se habilita), con un límite por IP. Valida formato, HMAC y versión, agrega la credencial a la cookie y responde 204 sin devolverla.
3. La página se recarga y lista las descargas, que usan URLs sin credenciales.

**Si algo falla:**
- **Error de red o del servidor:** hasta 3 reintentos con espera, con la credencial solo en memoria. Si no alcanza: "No pudimos validar el enlace: abrí de nuevo el enlace del email o pedí uno en Mis compras". La credencial no queda en la barra de direcciones ni en el almacenamiento del navegador; el enlace del email sigue sirviendo.
- **Credencial inválida o de una versión vieja:** sin reintentos; el mismo mensaje, con `/mis-compras`.
- **Sin JavaScript:** un `<noscript>` explica que hace falta JavaScript u otro navegador. La credencial nunca sale del navegador.

**Encabezados en `/descargas`, `/api/acceso`, `/compra/exito` y las respuestas de archivo:** `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex`, `X-Content-Type-Options: nosniff`, y en las páginas una CSP restrictiva (`default-src 'self'`, script por hash, `connect-src 'self'`, `frame-ancestors 'none'`). Los archivos se sirven con `Content-Disposition: attachment`.

**Además:** el código nunca registra cuerpos, cookies ni URLs con credenciales; el panel reenvía el email pero no muestra credenciales; el proveedor de email se configura con el seguimiento de clics desactivado, porque reescribir los enlaces haría pasar la credencial por un tercero.

**No garantizado:** `replaceState` reemplaza la entrada actual del historial, pero **no está verificado** si cada navegador guarda la URL original en su historial global (se revisa en Chrome en la etapa F). La credencial sigue en el email del comprador.

### Descarga inmediata y recuperación

- **Al volver de Mercado Pago,** `/compra/exito` verifica el pago en el momento; si el pedido está `paid` y la cookie tiene su credencial, **muestra la descarga sin esperar el email**. Si no está la cookie (otro navegador), indica que el acceso llega por email y ofrece `/mis-compras`. Con el pago verificado, se quitan del carrito los productos de ese pedido; un pago pendiente o rechazado no cambia el carrito.
- **Límite de consultas del retorno:** la dirección del retorno la puede escribir cualquiera. Antes de consultar a Mercado Pago, una sola sentencia de D1, atómica, reserva un turno en `return_checks` solo si se cumplen todas estas condiciones:
  - el `external_reference` de la dirección es un pedido existente (los números de pedido son de 128 bits al azar y no se pueden adivinar);
  - ese pedido no se consultó en los últimos 10 segundos;
  - esa IP hizo menos de 10 consultas en el último minuto (**protección secundaria**: la IP sale del encabezado `CF-Connecting-IP`, y que un cliente no pueda falsificarlo no está verificado; se comprueba en la etapa F);
  - la tienda hizo menos de 60 consultas desde el retorno en el último minuto (**protección principal**: no depende de la IP).

  Sin turno, no se consulta. Los valores son decisiones operativas, sin datos de tráfico real; se revisan después de la etapa G.

  **La IP nunca se guarda ni se registra.** Se guarda un HMAC-SHA256 hecho con una clave derivada del access token: `HMAC(MP_ACCESS_TOKEN, "jf-retorno-ip:v1")`. Sin el token, el hash no se puede revertir probando todas las IPv4, y no hace falta otra variable. Cambiar el token solo reinicia los contadores. Las IPv6 se agrupan por su prefijo `/64`, que suele pertenecer a una sola conexión; si no, cambiar de dirección dentro del mismo bloque evadiría el límite por IP. Una IPv4 escrita como IPv6 (`::ffff:a.b.c.d`) cuenta como IPv4. Las filas se borran a las 24 horas.
- **Sin estados guardados en el retorno:** el mensaje sale solo de la consulta hecha en esa visita y solo si el pago es del pedido de la dirección. Sin consulta (sin turno, error de Mercado Pago o pago de otro pedido) se muestra el mensaje neutro del retorno, **nunca** el estado guardado en la base. Ese estado solo se actualiza cuando alguien consulta el pago: hasta la etapa B (reverificación y avisos) podría no reflejar una devolución o un contracargo.
- **Cuándo un retorno marca un pedido como pagado (implementado en la etapa A):** el retorno solo guarda el pago consultado en esa visita, y lo guarda en el pedido de su `external_reference` en Mercado Pago, nunca en el de la dirección. Por eso un pedido solo pasa a `paid` desde un retorno cuando ese pago es **válido** (cuenta, importe y moneda), está **aprobado** y **corresponde a ese pedido**. La página muestra "aprobado" y quita del carrito los productos del pedido solo en ese caso. Si la dirección trae un pago de otro pedido, ese pago se vuelve a guardar en su propio pedido, sin cambiar el de la dirección, y la página muestra el mensaje neutro.
- **`/mis-compras`:** recibe un email y envía, **solo a ese email**, un mensaje con los enlaces de sus pedidos pagados. Responde lo mismo exista o no el email, con un límite por email e IP (`recovery_requests`).
- **Cada descarga** verifica la credencial, que el pedido esté `paid` y que el ítem no esté bloqueado; sirve el PDF actual desde R2 y suma `download_count`.
- La columna existente `orders.access_token_hash` queda sin uso.

### Cómo quedó en la etapa C (implementada el 19 de noviembre de 2026)

- **Archivos:**
  - [src/lib/access.ts](../src/lib/access.ts): credencial, comparación, cookie, revocación, enlace del email y límite del canje.
  - [src/lib/downloads.ts](../src/lib/downloads.ts): el **único** módulo de la tienda que lee `product_files` y el depósito de PDFs, junto con la ruta `/descargas/<pedido>/<producto>`. Una prueba lo comprueba.
  - `/api/acceso`: el canje.
  - `/descargas`: la página, con `public/js/descargas.js` y `script-src 'self'`.
- **Quién descarga:** cada descarga exige, en el servidor:
  - una credencial válida **de ese pedido** en la cookie;
  - `orders.status = 'paid'` **y** al menos un pago vigente del pedido, con la misma definición que la confirmación (`VIGENTE`);
  - el ítem del pedido no bloqueado;
  - un PDF actual.

  La clave del depósito sale solo de la base. Ante cualquier fallo, 404 sin ningún byte del archivo. `needs_review` **no** se consulta: es una marca administrativa (sección 3). Un pedido conserva el acceso con una devolución parcial, un cobro duplicado o una compra repetida, mientras tenga un pago vigente.
- **Límite del canje:** 20 intentos por IP cada 10 minutos, válidos o no, en `access_attempts` (migración `0006`).
  - **No consumen intento:** un tipo de contenido, un origen o un método equivocados.
  - **Sí lo consume:** un cuerpo mal formado, demasiado grande, incompleto o que tarda demasiado.
  - **Atomicidad:** una sola sentencia cuenta e inserta, y el mismo batch borra lo de más de 24 horas. D1 ejecuta las escrituras de una base en serie, así que dos pedidos a la vez no pueden pasar el límite.
  - **La IP:** sale **solo** de `CF-Connecting-IP`. Sin ese encabezado, en local se usa `desconocida` y en cualquier otro caso se rechaza.
  - **El hash:** `HMAC(clave, IP normalizada)`, con `clave = HMAC(ACCESS_TOKEN_SECRET, "jf-acceso-ip:v1")`. Usa la normalización de la etapa A (`hmacIp` en `return-checks.ts`), y es distinto del hash del retorno y de cualquier firma.
- **Lectura del cuerpo en `/api/acceso`:** nunca se cree en `Content-Length`.
  - **Rechazo temprano** (tipo, origen, secreto, IP o límite): el cuerpo se descarta solo si declara `Content-Length` de hasta 4 KB, leyendo como máximo 4 KB y durante 1 segundo como máximo. Sin largo declarado, con uno mayor o al vencer el tope, se cancela sin leerlo.
  - **Lectura de la credencial**, después de reservar el intento: se acumulan como máximo 512 bytes, con un tope de 2 segundos. Un cuerpo mayor, un `Content-Length` declarado mayor a 512, uno incompleto o uno que no termina se rechaza con 400 y se cancela la lectura.
  - **Límite del entorno:** si un solo paquete del cliente supera los 512 bytes, el runtime ya lo tiene en memoria al recibirlo; se descarta sin acumularlo.
- **Descarga inmediata:** "Ir a pagar" guarda la credencial del pedido en la cookie, solo si el secreto es válido; el pago nunca depende de eso. El retorno "aprobado" muestra los enlaces de descarga si este navegador tiene esa credencial, y no reescribe la cookie.
- **CSP de `/descargas`:** bloquea los dos scripts en línea del diseño general (solo animaciones de entrada). En esa página el contenido se ve sin animación, que es el comportamiento previsto sin JavaScript.
- **Verificado en la prueba manual (21 de noviembre):** Chrome acepta la cookie `__Host-` en `http://localhost` (sección 11).
- **Sin verificar:** el historial del navegador con el fragmento (etapa F).
- **`/mis-compras` y el email de acceso son de la etapa D.** La recuperación de compras anteriores, con todos los pedidos pagados de un email, la implementa D, y por eso el límite de 10 credenciales en la cookie no implica perder el acceso. D usa la credencial y el enlace de `access.ts` tal cual.
- **Revocación:** `revokeAccess` (incrementar `access_version`) queda lista; el botón del panel y el bloqueo de ítems son de la etapa E.

## 7. Email

- **El pago y el acceso nunca dependen del email.** Primero se confirma el pago (batch); después el envío corre aparte (`waitUntil`) y un fallo solo actualiza las columnas del email.
- **Sin envíos simultáneos:** el envío se toma con `UPDATE … SET email_status = 'sending', email_claimed_at = ahora WHERE email_status IN ('none', 'failed') OR (email_status = 'sending' AND email_claimed_at vencido hace 10 minutos)`. Solo quien lo toma envía. Al terminar: `sent`, o `failed` con `email_attempts` y `email_last_error`.
- **Clave de idempotencia estable por envío lógico:** un envío lógico es "el email de acceso de este pedido". Su clave (`email_send_key`, al azar) se genera **una sola vez**, al iniciarse el envío lógico, y se guarda en el pedido **antes** del primer intento. Todos los reintentos de ese envío usan **la misma clave**, también cuando el resultado anterior es incierto (el proveedor pudo haberlo enviado y la respuesta se perdió, o la corrida se cortó con el envío en `sending`): así el proveedor descarta el duplicado. La clave **no** depende del número de intento.
- **Reenvío manual:** un reenvío pedido desde el panel inicia un envío lógico **nuevo**, con una clave nueva, porque es intencional. Cada pedido de `/mis-compras` es también un envío propio, con su propia clave.
- **Límite de la protección:** el proveedor descarta duplicados solo dentro de su ventana de idempotencia. Que soporte la clave, y cuánto dura esa ventana, son requisitos para elegirlo (etapa D). Si la ventana es más corta que el período de reintentos (7 días), un reintento posterior a la ventana puede producir un email repetido, con el mismo enlace.
- **Reintentos:** el Cron reintenta los pedidos `paid` con `none` o `failed` (o `sending` vencido) en cada corrida durante 24 horas y después a diario durante 7 días, siempre con la clave del envío lógico en curso; si sigue sin enviarse, queda visible en el panel. Desde el panel se puede reenviar en cualquier momento.
- **Sin duplicar entregas ni cobros:** el email solo lleva el enlace; no cambia pagos ni pedidos.
- Proveedor: a elegir antes de la etapa D, con su costo, con soporte de clave de idempotencia y con el seguimiento de clics desactivable (sección 16).

## 8. Restitución por contracargo resuelto a favor

Es la **única acción manual de acceso** del MVP. No hay un sistema general de decisiones manuales.

- **Dónde:** en el panel, con la sesión, el CSRF y Cloudflare Access que ya protegen al panel.
- **Cuándo está disponible:** solo para un pago válido cuyo estado actual sea `charged_back`. Antes de aplicarla, el panel vuelve a consultar el pago con `getPayment`; si ya no está `charged_back`, la acción se cancela y el pago se actualiza normalmente.
- **Qué exige:** un motivo (de 10 a 500 caracteres) y una referencia a la evidencia verificada (por ejemplo, el número del caso de contracargo y dónde se revisó su resolución), sin datos personales del comprador.
- **Qué registra:** un evento nuevo en `payment_events` (`restitucion_contracargo`) con el responsable, la fecha, el motivo, la referencia y el estado y detalle del pago en ese momento. El pago guarda solo un puntero a ese evento y el detalle al que aplica (`chargeback_restitution_event_id`, `chargeback_restitution_detail`). **El historial del pago no se modifica**: `payment_events` solo admite agregar, y el estado del pago sigue siendo el que informa Mercado Pago.
- **Qué hace:** ese pago cuenta como vigente **mientras siga `charged_back` con el mismo detalle**. Si Mercado Pago informa cualquier cambio, la restitución deja de aplicar y el pago vuelve a `needs_review`.
- **Protegida en la base:** un disparador rechaza el puntero salvo que apunte a un evento `restitucion_contracargo` del mismo pago y pedido, registrado con `charged_back` y el mismo detalle, y que el pago sea válido y siga en ese estado y detalle. Ninguna escritura puede dar acceso a un contracargo sin una restitución documentada.
- **No ignora otros impedimentos:** el ítem bloqueado sigue bloqueado, un pago no válido no puede restituirse y el resto del cálculo del estado del pedido no cambia.
- **Sin deshacer en el MVP:** una restitución equivocada no tiene una acción para anularla (sería otra decisión manual); es un riesgo aceptado (sección 15).

## 9. Límites de Cloudflare, presupuesto y CPU

Límites documentados ([límites de Workers](https://developers.cloudflare.com/workers/platform/limits/), [límites de D1](https://developers.cloudflare.com/d1/platform/limits/), consultados el 14 de noviembre de 2026):

| Límite | Plan gratuito | Plan pago (mínimo US$ 5 por mes) |
|---|---|---|
| Subrequests por invocación (`fetch` y llamadas a D1, R2 o KV; un `db.batch()` cuenta como una) | 50 | 10.000 (consultas a D1: 1.000) |
| CPU por invocación, también en Cron | 10 ms | 30 s con Cron de menos de 1 hora |
| Duración de una invocación de Cron | 15 minutos | 15 minutos |
| Duración de una consulta o batch de D1 | 30 s | 30 s |
| Cron Triggers por cuenta | 5 | 250 |
| Conexiones esperando respuesta a la vez | 6 | 6 |
| Pedidos por día | 100.000 | Sin límite |

### Presupuesto de una corrida

Fijo por corrida: 2 llamadas (el batch que reserva el trabajo y el que registra la corrida y libera lo no procesado). Presupuesto para unidades: 45. Tope: **47 llamadas por corrida, garantizado por el contador** que envuelve todas las llamadas.

| Escenario | Llamadas por unidad | Unidades por corrida | Llamadas totales |
|---|---|---|---|
| Solo páginas de búsqueda, reverificaciones o cierres | 2 | 22 | 2 + 44 = 46 |
| Solo pagos de la bandeja o emails (peor caso por unidad) | 3 | 15 | 2 + 45 = 47 |
| Un pedido con k pagos nuevos | 2 por página + 3 por pago | Se reparte entre corridas | Nunca más de 47 |

No hay un tamaño de lote fijo, y el avance mínimo es una unidad por corrida. Con 96 corridas por día y el peor caso por unidad, son unas 1.440 unidades diarias.

### Medición de CPU

Esperar respuestas no cuenta como CPU; lo que cuenta es procesar JSON y armar consultas. El límite gratuito es de 10 ms por invocación y **no está medido**. Hay dos pruebas distintas, las dos en la etapa B:

1. **Prueba local, automática, sin cuentas:** los escenarios de la tabla contra el simulador. Comprueba el tope de 47, el avance mínimo, las reservas, la hora límite y que una corrida cortada no pierde nada. **No mide CPU**: `wrangler dev` no aplica el límite y, dentro de un Worker, el reloj no avanza mientras se ejecuta código.
2. **Medición real en Cloudflare, solo si se usa el plan gratuito:** un Worker y una D1 temporales con la observabilidad activada (`observability.enabled`), con las respuestas de Mercado Pago simuladas en memoria con el tamaño real de las del sandbox. El CPU de cada invocación se lee del campo `$workers.cpuTimeMs` de los registros de invocación de [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) (publicado desde abril de 2025 según el [changelog](https://developers.cloudflare.com/changelog/post/2025-04-09-workers-timing/); en milisegundos enteros según [Workers Trace Events](https://developers.cloudflare.com/logs/logpush/logpush-job/datasets/account/workers_trace_events/)), con el [Query Builder](https://developers.cloudflare.com/workers/observability/query-builder/). Workers Logs registra también las invocaciones de Cron y está en el plan gratuito (200.000 eventos por día, 3 días). El panel de métricas y GraphQL solo dan percentiles agregados ([métricas](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/)), y Cloudflare documenta un margen ("rollover") por el que los percentiles altos pueden superar el límite sin errores. **No verificado** si `wrangler tail` muestra el CPU. Los recursos temporales se borran al terminar. **Criterio:** si el peor escenario supera 5 ms (la mitad del límite), se reduce el presupuesto o se decide el plan pago, con aprobación de su costo. Con el plan pago, alcanza con la prueba local y la observación en la etapa G.

**Peticiones HTTP de la tienda,** peor caso en llamadas: aviso unas 7 (bandeja, `getPayment`, batch y email), retorno unas 7, canje del enlace 2, descarga 2 (D1 y R2), `/mis-compras` unas 5 (un solo email con todos los enlaces). El CPU de las páginas de Astro tampoco está medido; se mide en la etapa G o junto con la medición real del Cron.

**Cron Triggers:** el MVP usa **uno** (en el Worker del panel, `*/15 * * * *`). El plan gratuito permite 5 por cuenta; los que ya existan en la cuenta de Joaquín se revisan antes de crear el nuestro. 96 corridas por día no se acercan al límite de 100.000 pedidos diarios.

## 10. Base de datos: migración `0005`

Una sola migración. `orders` se reconstruye con la estrategia verificada el 14 de noviembre (sección 11): copia temporal, borrar, crear la tabla con su nombre final, reinsertar y borrar la copia, con `PRAGMA defer_foreign_keys`. **Nunca renombrar la tabla nueva.**

| Cambio | Contenido |
|---|---|
| `orders` reconstruida | `CHECK` de estado con los valores de `0001` más `disputed` y `charged_back`, así ningún dato existente hace fallar la migración. `email_status` suma `sending`. Columnas nuevas: `access_version`, `next_check_at`, `lease_run`, `search_offset`, `preference_closed_verified_at`, `email_send_key`, `email_attempts`, `email_last_error`, `email_claimed_at`, `email_sent_at`. Se recrean sus índices |
| `payments` (nueva) | Solo pagos de pedidos de la tienda: `payment_id`, `order_id` (obligatorio), estado y detalle, importe, importe devuelto, moneda, `valid`, `validation_error`, `needs_review`, `review_reason`, `date_approved`, `mp_updated_at`, `next_check_at`, `lease_run`, `chargeback_restitution_event_id`, `chargeback_restitution_detail` y fechas. Disparadores que solo aceptan una restitución válida (sección 8) |
| `return_checks` (nueva) | Turnos de consulta del retorno: pedido, HMAC de la IP (IPv6 por `/64`) y fecha (sección 6) |
| `payment_events` (existente) | Solo `ADD COLUMN` (origen, tipo, importe, moneda, referencia, detalle, responsable, motivo, referencia de evidencia) y disparadores que rechazan `UPDATE` y `DELETE` |
| `payment_notifications` (nueva) | Bandeja: id (del aviso o `busqueda:<pago>`), origen, número de pago, tipo, recibido, `attempts`, `last_error`, `next_check_at`, `lease_run`, `processed_at` |
| `recovery_requests` (nueva) | Límite de `/mis-compras` por email e IP |
| `access_attempts` (migración `0006`, etapa C) | Límite del canje (`/api/acceso`): HMAC de la IP (64 caracteres, con `CHECK`) y fecha ISO. Índices `(ip_hash, attempted_at)` y `(attempted_at)`; las filas se borran a las 24 horas, con el siguiente intento |

Las restricciones que exigen un valor usan `COALESCE` o `IS NOT NULL`: en SQLite un `CHECK` que da `NULL` pasa (comprobado el 14 de noviembre).

## 11. Verificaciones

**Hechas** (sobre copias de la base en el scratchpad y en el sandbox, sin tocar el proyecto):

- 14 de noviembre: reconstruir `orders` creando `orders_new`, borrando `orders` y renombrando **falla** en el SQLite de Node (el `COMMIT` da `FOREIGN KEY constraint failed` aunque `foreign_key_check` daba 0) y en Wrangler ("internal error"); en los dos casos se revierte todo. La estrategia sin renombrar funciona en los dos: datos idénticos (sumas de verificación), `foreign_key_check` 0, `integrity_check` ok, índices recreados. Con un estado no permitido la migración se detiene sin dejar nada a medias. Son verificaciones de un borrador, no de la migración final.
- 14 de noviembre: los disparadores de solo agregado, inmutabilidad y sin borrado funcionan en las dos bases migradas (67 casos sobre un borrador más amplio que este MVP).
- 14 de noviembre: `GET /merchant_orders/{id}` responde y vincula pagos con preferencias (no lo usa el MVP).
- 14 de noviembre: la referencia oficial de devoluciones no enumera sus estados; el MVP usa solo el estado del pago (`refunded`, `approved` con devolución parcial).
- 14 de noviembre: modo binario ([documentación](https://www.mercadopago.com.mx/developers/es/docs/checkout-pro-preferences/additional-settings/binary-mode)): con `binary_mode: true` el pago solo queda aprobado o rechazado; lo que habría quedado pendiente o en revisión se rechaza, lo que puede bajar la aprobación. **El MVP no depende de él.**
- 15 de noviembre: límites de Cloudflare, campo `$workers.cpuTimeMs` de Workers Logs y significado de los detalles de `charged_back` en la documentación (secciones 3 y 9).
- 15 de noviembre, en el sandbox (solo lectura): `GET /users/me` responde con el token de prueba, y su `id` coincide con el `collector_id` de un pago de la tienda. Es lo observado con un solo token; la comprobación con el de producción sigue pendiente.
- 17 de noviembre, en la base local: se aplicó `0005` (`npm run db:migrate`) después de guardar una copia completa de `.wrangler/state`, verificada por hash. Antes y después: `integrity_check` ok, `foreign_key_check` 0, y los 13 pedidos, sus 15 ítems y los eventos idénticos en sus columnas originales.
- 17 de noviembre, en el sandbox (solo lectura): la cuenta del token es la de `MP_COLLECTOR_ID` (`scripts/verify-mp-account.mjs` dio "coinciden") y Mercado Pago la marca como cuenta de prueba (`test_user`, MLA).
- **17 de noviembre, prueba de punta a punta de la etapa A en el sandbox.** Fue con la tienda local, la cuenta compradora de prueba y tarjetas de prueba, sin túnel: el retorno se abrió a mano. Todos los pagos fueron con tarjeta de crédito, en 1 cuota y sin cupón, por 12.990 ARS. En los tres primeros casos, `transaction_amount` coincidió exactamente con el total del pedido, igual que la moneda, la cuenta (`collector_id`) y el `external_reference`.

  | Caso | Mercado Pago | Página | Pedido | `payments` | Carrito |
  |---|---|---|---|---|---|
  | `APRO` | `approved` / `accredited` | Aprobado | `paid` | `approved`, `valid = 1` | Se quitó el producto |
  | `OTHE` | `rejected` / `cc_rejected_other_reason` | El pago no se completó | `pending` | `rejected`, `valid = 1` | Sin cambios |
  | `CONT` | `in_process` / `pending_contingency` | Tu pago está en proceso | `pending` | `in_process`, `valid = 1` | Sin cambios |
  | Pago de `APRO` con el pedido de `OTHE` en la dirección | — | Mensaje neutro, sin `Set-Cookie` | `OTHE` sigue `pending`; `APRO` sigue `paid` | Sin pagos ni eventos nuevos. Solo cambió el `updated_at` del pago de `APRO`, guardado otra vez en su propio pedido | Sin cambios |

  Cada pago dejó un solo evento `pago` con origen `retorno` en su pedido, y ningún evento sin pedido. **No se probaron** cupones ni descuentos de Mercado Pago, cuotas con interés, otros medios (dinero en cuenta, débito), avisos, devoluciones, disputas ni contracargos reales.
- **18 de noviembre, en el sandbox (solo lectura, etapa B1):**
  - **Búsqueda de pagos:** `GET /v1/payments/search` acepta `external_reference`, `sort=date_created`, `criteria=asc`, `offset` y `limit` hasta 1000 (1001 da 500), y ordena por fecha de creación sin repetir entre páginas.
  - **Preferencia:** `GET /checkout/preferences/{id}` trae `expires` y `expiration_date_to`.
  - **Búsqueda de preferencias:** `GET /checkout/preferences/search?external_reference=` devuelve `elements` con la preferencia del pedido.
- **18 de noviembre, en local:** `wrangler dev --test-scheduled` dispara el Cron del panel (prueba `cron`).
- **18 y 19 de noviembre, prueba local del Cron contra el sandbox (tarea 9 de B1).**
  - **Cómo:** tres corridas, cada una con un solo disparo de `--test-scheduled` sobre la base local, con un respaldo verificado por hash antes de cada una y la base comparada completa antes y después.
  - **Solo lectura en Mercado Pago:** el Worker habló con la API a través de un proxy local que **solo dejaba pasar `GET`** y rechazaba cualquier otro método. No hubo ningún intento bloqueado, ni se creó, modificó o canceló nada.
  - **Credenciales del panel:** verificadas con `scripts/verify-mp-account.mjs` (coinciden; cuenta de prueba `test_user`, MLA).

  | Corrida | Llamadas (Mercado Pago / D1) | Resultado |
  |---|---|---|
  | 1 (18/11) | 47 (24 / 23); cortó por el tope | Pagos de A agendados (APRO cada día, OTHE nunca más, CONT cada 15 minutos); 10 pedidos revisados; 7 cierres de preferencia verificados; 3 pagos desconocidos encolados |
  | 2 (18/11) | 32 (15 / 17) | Los 3 encolados procesados; 3 pagos desconocidos más, encolados |
  | 3 (19/11) | 45 (23 / 22) | Los otros 3 procesados; los 16 pedidos revisados; ningún pago desconocido |

  - **Seis pagos conciliados**, todos de la cuenta de prueba y con su `external_reference` igual al pedido. Eran los de las pruebas manuales del **paso 11** (13 de noviembre) y del **paso 12.1** (14 de noviembre), que la tienda todavía no confirmaba:
    - dos `approved`, con titular de tarjeta `APRO`: los pedidos `bcf166b4…` y `2e21cb27…` **pasaron a `paid`**;
    - cuatro `rejected`, con sus pedidos que siguen `pending`.
  - **Pagos de la etapa A:** APRO, OTHE y CONT conservaron su estado y su pedido. CONT sigue `in_process` según Mercado Pago.
  - **Controles:** un evento por pago, sin referencias cruzadas, integridad ok y 0 errores de claves foráneas.
- **19 al 21 de noviembre, prueba manual de la etapa C** con la tienda local (`npm run dev`), el `ACCESS_TOKEN_SECRET` real en `.dev.vars` y una compra en el sandbox, sin túnel.
  - **Preflight:** `GET /descargas/<pedido inexistente>/prueba` sin cookie. Primero dio 503, porque el secreto estaba en `admin/.dev.vars`, que la tienda no lee; con el secreto en `.dev.vars`, 404 (secreto válido). Las variables de Mercado Pago se comprobaron presentes con `scripts/verify-mp-account.mjs` bajo la guardia de red, sin llegar a Mercado Pago.
  - **Compra:** pedido `08a94d9a…` de `recetas-proteicas`, pagado con la cuenta compradora de prueba y la tarjeta `APRO`: pago `18951724…`, `approved` / `accredited`, 12.990 ARS, cobrado por la cuenta de `MP_COLLECTOR_ID`.
  - **Pedido del pago:** Mercado Pago no volvió solo a la tienda, y la base tenía dos pedidos pendientes iguales. Se identificó con una única consulta de solo lectura autorizada (`GET /v1/payments/{id}` del pago `18951724…`): su `external_reference` coincidió con exactamente un pedido.
  - **`live_mode: true`:** esa operación de prueba llegó con `live_mode: true` aunque fue entre cuentas de prueba, con tarjeta de prueba y **sin dinero real**. Coincide con lo observado antes (documento ampliado); por eso la cuenta se valida por `collector_id` y no por `live_mode`.

  | Comprobación | Resultado |
  |---|---|
  | "Ir a pagar" | `Set-Cookie` de `__Host-jf_compras` con `Secure`, `HttpOnly`, `Path=/`, `SameSite=Lax`, 180 días y sin `Domain`; Chrome la aceptó en `http://localhost` |
  | Descarga inmediata | El retorno aprobado mostró "Descargar …" y el PDF se bajó bien |
  | `/descargas` en el navegador original | Listó la compra y la descarga funcionó |
  | Canje en otro navegador (incógnito) | `/descargas#<credencial>`: la compra apareció y la descarga funcionó |
  | Credencial alterada | Rechazada con "No pudimos validar el enlace…", sin cookie |
  | Base después de las descargas | Pedido `paid` con su pago vigente; `download_count = 3` y `last_download_at` de la última; 4 intentos en `access_attempts`, que no guarda el resultado de cada canje; integridad ok y 0 errores de claves foráneas |
  | Revocación (21/11) | Con respaldo previo verificado, `access_version` de 1 a 2 con un `UPDATE` condicionado a 1, la misma sentencia que `revokeAccess`. Sin cambios en el resto del pedido, sus pagos, ítems y contadores, ni en otros pedidos. En los dos navegadores, `/descargas` dejó de mostrar la compra y la descarga directa dio "No encontrado" |

  - **Revisión:** el pago quedó con `needs_review` ("posible compra repetida", por una compra anterior de prueba del mismo producto). No quitó el acceso, como define la sección 6.
  - **Pedido revocado:** el pedido de prueba no puede recuperar el acceso hasta la etapa D (email y `/mis-compras`).
  - **Respaldos:** en `Documents\Backups\jfitness-store` (`respaldo-0006-…` antes de la migración y `respaldo-revocacion-…` antes de revocar).

**Pendientes:**

| Qué | Cuándo | Quién |
|---|---|---|
| Reserva atómica con `UPDATE … RETURNING` en **D1 remoto**: en local funciona con Wrangler (prueba `cron`) | Etapa G | Claude |
| CPU real del Cron (solo con el plan gratuito) | Etapa B2, cuando se decida el plan de Cloudflare | Claude, con `wrangler login` y autorización para los recursos temporales || Clave de idempotencia y seguimiento de clics desactivable en el proveedor de email | Etapa D | Claude, al presentar las opciones |
| Modo binario con la tarjeta `CONT`, con y sin él | Etapa F | Joaquín paga en el sandbox; decide después si se adopta |
| Si los avisos de `notification_url` llegan firmados | Etapa F | Automático durante la prueba |
| Si Chrome guarda en su historial la URL original con el fragmento | Etapa F | Claude |
| Que un cliente no pueda falsificar `CF-Connecting-IP`: por el túnel, una petición con un valor falso tiene que guardar el HMAC de la IP real | Etapa F | Claude |
| Un reembolso real en el sandbox (por la API) | Etapa F | Claude, con autorización |
| Pago con cupón o descuento de Mercado Pago y pago en cuotas con interés: que `transaction_amount` siga igual al total del pedido (**no validado en una prueba real**) | Etapa F, si el sandbox lo permite; si no, en la compra real de la etapa G | Joaquín paga; Claude verifica en solo lectura |
| CPU de las páginas de la tienda; Cron Triggers que ya existan en la cuenta | Etapa G | Claude, con la sesión de Wrangler iniciada |
| `MP_COLLECTOR_ID` de producción corresponde al token de producción (`scripts/verify-mp-account.mjs`). **Obligatoria antes de publicar** | Etapa G | Joaquín ejecuta el script con las credenciales de producción; solo informa si coinciden |
| Quién recibe el dinero en `charged_back` con `settled` y `reimbursed` | Sin fecha, no bloquea | Consulta al soporte de Mercado Pago o un caso real |

## 12. Pruebas que se agregan

Con el simulador, en cada etapa, solo para las protecciones nuevas: estados del pedido (incluidos `disputed` y `charged_back` con y sin restitución), `needs_review` sin efecto en el acceso, segundo pago en un pedido pagado, bandeja con intentos acumulativos, unidades y presupuesto (tope de 47, avance mínimo, reservas, corridas superpuestas, corte antes de guardar), secuencia de preferencias, credencial HMAC (otro pedido, otra versión, formato inválido, cookie alterada), canje del enlace (origen, tipo de contenido, fallos), email sin envíos simultáneos y restitución (solo `charged_back`, motivo y evidencia, historial intacto, deja de aplicar al cambiar el detalle). Pocas roturas, una por protección crítica.

### Roturas en la etapa A

- **Pagos:** 12 roturas propias (`npm run test:mutations -- --suite=payments`), sin Worker: precedencia de estados, validación, restitución y límites del retorno.
- **Tienda:** las 18 roturas de productos que tocan código de la tienda (`src/` y `astro.config.mjs`) se corren solo contra las partes `checkout` y `checkout-return`, con `--parts=checkout,checkout-return`. Son las únicas partes cuyas pruebas cambiaron. Las partes `store` y `cart` no cambiaron sus pruebas ni el código que ejecutan.
  - **Rotura nueva, "Aprobado tomado del pedido":** el retorno vuelve a mostrar "aprobado" con solo mirar el estado del pedido. La detecta únicamente la prueba de `checkout-return` "Un pedido pagado por un pago guardado antes no muestra aprobado si el pago de la visita no lo está" (registrada el 16 de noviembre).
  - **Las 8 que no afectan `checkout`** (catálogo, portadas, carrito y creación del pedido) se corrieron una vez, el 16 de noviembre, contra `cart`, `store` y `product-rules`, sus partes de detección: 6 detectadas y 2 con pruebas adicionales.
  - **Listas actualizadas:** "Tienda muestra archivados" suma la prueba de `store` "Un borrador, un despublicado o un archivado no aparecen, y su ficha y su portada dan 404". "Tienda muestra no publicados" suma dos de `cart`: "Lo que no está a la venta no entra, aunque se escriba a mano en la cookie" y "Un producto que deja de estar a la venta desaparece del carrito". Esas listas venían de antes de que existieran `store.test.mjs` (paso 9) y `cart.test.mjs` (paso 10). Antes de registrarlas se revisó que cada prueba adicional falla por el error que provoca la rotura: el producto aparece en la tienda o entra al carrito.
- **Panel: las 100 roturas restantes no se corren en la etapa A.** Modifican solo `admin/src`, que la etapa A no cambió. Las pruebas de `checkout` y `checkout-return` no ejecutan el panel: preparan los datos con SQL directo. Ninguna de esas roturas puede cambiar de resultado en las partes nuevas o modificadas.
- **Riesgo residual de no correrlas.** La etapa A cambió dos cosas que comparten todas las partes:
  - la migración `0005`, que se aplica en cada Worker de prueba y reconstruye `orders`;
  - la preparación de las pruebas de la tienda (`store-setup.mjs`), que vacía `payments`, `payment_events` y `return_checks` y suma `MP_COLLECTOR_ID`.

  Si alguno de esos cambios alterara el comportamiento del panel, lo mostraría la batería completa (`npm run test:all`), que corre todas las partes sin roturas y pasa. Lo que no se comprueba es que cada una de esas 100 roturas siga haciendo fallar exactamente sus pruebas esperadas con la migración nueva. Como esas pruebas no leen `orders` ni las tablas nuevas, salvo las partes de la tienda, el riesgo es bajo: a lo sumo una lista de esperadas desactualizada, no una protección sin probar. Se revisa en la próxima corrida completa de roturas de productos.

### Pruebas y roturas de la etapa B1

- **Partes nuevas:**
  - `reconcile`: 16 pruebas, sin Worker. Cubren los plazos, la firma, la bandeja y la corrida del Cron: pagos y pedidos sin agenda, búsqueda y bandeja, tope de 47 y avance mínimo, los escenarios de la sección 9, corridas a la vez, reserva tomada por otra corrida, hora límite, falla al guardar, cierre de preferencias y paginación.
  - `notify`: 3 pruebas, con la ruta del aviso sobre la tienda compilada.
  - `cron`: 2 pruebas, con el Cron en el Worker del panel.
- **Roturas:** 8 propias (`npm run test:mutations -- --suite=reconcile`), una por protección: firma, intentos acumulativos, reserva de otra corrida, tope por unidad, hora límite, liberación, fin de la secuencia y pagos sin agenda. Todas detectadas el 18 de noviembre. Además, el contador de llamadas corta la corrida si alguna vez se pasara de 47.

### Pruebas y roturas de la etapa C

- **Partes nuevas:**
  - `access`: 13 pruebas, sin Worker. Cubren la comparación de tiempo constante, la firma (otro pedido, otra versión, otro secreto, otro prefijo, alterada en cualquier posición, recortada, alargada, no canónica), la cookie (validación, repetidas, largo, desalojo, atributos), la revocación, el límite del canje (25 a la vez dan 20 turnos, ventana, borrado a las 24 horas), el hash de la IP, la migración `0006` y quién descarga según los estados reales.
  - `downloads`: 10 pruebas, sobre la tienda compilada con un secreto y un PDF sintéticos. Cubren el canje, los rechazos sin consumir intento, la lectura del cuerpo acotada a 512 bytes y 2 segundos (por partes, incompleto o con `Content-Length` falso), el límite con pedidos simultáneos, la página, la descarga válida, la manipulación, los estados, la descarga inmediata y que ninguna credencial quede en el registro.
- **Ajustes en partes existentes:** `store` acota la prohibición de leer PDFs a los dos archivos de descargas y suma la ruta nueva sin credencial a "Ninguna dirección de la tienda entrega un PDF". `store-setup` usa un secreto sintético por corrida y vacía `access_attempts`.
- **Roturas:** 14, todas detectadas el 19 de noviembre.
  - 11 en `npm run test:mutations -- --suite=access`: firma sin el pedido, firma sin la versión, comparación con `===`, cookie sin recalcular la firma, desalojo de la credencial nueva, canje sin límite, hash de IP sin etiqueta propia, descarga sin pago vigente, descarga sin exigir el pago, ítem bloqueado descargable y clave del depósito tomada de la dirección.
  - 3 en `--suite=downloads`: canje sin control de origen, descarga con la credencial de cualquier pedido y descarga sin validar la credencial.
  - **Sin rotura:** quitar solo `o.status = 'paid'` no tiene efecto observable, porque la confirmación nunca deja un pedido con un pago vigente fuera de `paid`. La condición se mantiene como defensa.

## 13. Etapas hasta publicar

| Etapa | Qué incluye | Depende de | Esfuerzo estimado |
|---|---|---|---|
| A. Confirmación | `0005`, función de confirmación, `payments` y eventos, estado del pedido (con `disputed` y contracargos), exclusión del efectivo, `notification_url`, retorno verificado, simulador ampliado | Aprobación | 2,5 a 3 días |
| B. Avisos y Cron | Aviso firmado, bandeja, Cron por unidades con reservas, presupuesto y hora límite, secuencia de preferencias y reverificación por estado; prueba local de carga; medición real de CPU si se usa el plan gratuito | A | 2 a 2,5 días |
| C. Entrega | Credencial HMAC, cookie `__Host-jf_compras`, canje del enlace, descarga inmediata, `/descargas`, R2, revocación, `/mis-compras` | A; `ACCESS_TOKEN_SECRET` en `.dev.vars` | 2 días |
| D. Email | Envío al pagar con clave de idempotencia, reintentos desde el Cron y el panel | A y C; proveedor elegido | 1 día |
| E. Panel mínimo | Pedidos, pagos en revisión, avisos fallidos, emails no enviados, reenviar acceso, restitución por contracargo | A a D | 1 a 1,5 días |
| F. Prueba integral en sandbox | Túnel; `APRO`, `OTHE`, `CONT` con y sin modo binario, un aviso real, un reembolso, historial del navegador | A a E; clave de avisos de prueba; sesión de Joaquín | 1 día |
| G. Publicación | Dominio, D1 y R2 remotos, secretos, Cron, Access en el panel, verificación de `MP_COLLECTOR_ID` contra el token de producción (obligatoria), textos legales, CPU de la tienda, compra real de bajo monto | F; proveedor y DNS del email; `wrangler login`; costos aprobados; credenciales de producción | 1 a 2 días |

Total estimado: **11 a 13 días de trabajo de Claude**, sin contar las revisiones de Joaquín. La falla de arranque `0xC0000409` (sin resolver) puede demorar las pruebas.

## 14. Fuera del MVP

**Para después del lanzamiento** (diseñado en el documento ampliado): adoptar el modo binario según la etapa F; sesión de pago, huella del carrito, reutilización y cierre activo de preferencias; decisiones manuales de acceso en general (incluido deshacer una restitución); incidencias con historial; validación manual y correcciones; tabla de devoluciones; detección por `payer.id`; límite duro de descargas; botón para invalidar las credenciales de un pedido (`access_version`); ajuste visual contra Ipanema; resto del panel (etapa 7).

**Descartado por ahora:** asignación extraordinaria de pagos huérfanos, códigos de verificación por email, uso de merchant orders, conversión de `cancelled` con `legacy_status`, cookie de sesión de 30 días por inactividad.

## 15. Riesgos aceptados

| Riesgo | Mitigación |
|---|---|
| Una pestaña vieja permite un segundo cobro mientras la preferencia sigue abierta | Búsqueda también en pedidos pagados, `needs_review` y reembolso manual |
| Un pago creado antes del vencimiento que no aparece en la búsqueda durante 30 días después del cierre verificado | Avisos y bandeja |
| Un cambio después de los plazos de reverificación (por ejemplo, un contracargo después de 13 meses) sin aviso | Avisos y bandeja; los plazos son operativos, no garantías |
| Un contracargo resuelto a favor de la tienda no devuelve el acceso solo | Restitución manual con evidencia (sección 8) |
| Una restitución equivocada no se puede deshacer en el MVP | Exige motivo y evidencia; deja de aplicar con cualquier cambio del pago |
| Un pago sin pedido no tiene seguimiento automático | Fila mínima para investigarlo en Mercado Pago |
| Email repetido si el proveedor no soporta clave de idempotencia o si un reintento cae fuera de su ventana | Clave estable por envío lógico; mismo enlace, sin efecto en pagos |
| La cookie de compra se pierde, o un pedido sale de ella por el límite de 10 | Enlace del email y `/mis-compras` con todos los pedidos pagados |
| El enlace del email no funciona sin JavaScript | Mensaje en `<noscript>`; otro navegador |
| Un navegador guarda en su historial la URL con el fragmento | Se verifica en Chrome en la etapa F |
| Un enlace compartido; el PDF se puede copiar una vez descargado | Contador de descargas, revocación al reembolsar, `access_version` |
| `ACCESS_TOKEN_SECRET` filtrado permite generar credenciales | Cambiarlo invalida todas; recuperación con `/mis-compras` |
| Duración de una corrida acotada solo si se cumplen los timeouts | Hora límite, unidades atómicas, reservas |
| CPU del plan gratuito (10 ms) sin medir | Medición real en la etapa B o plan pago |
| Pagos `in_process` sin acceso hasta aprobarse; modo binario sin verificar | Reconciliación cada 15 minutos; prueba en F |
| Límites de uso de la API de Mercado Pago desconocidos | Presupuesto por corrida; un error es un fallo que se reintenta |
| Alguien abusa del retorno con números inventados o muchos pedidos | Turno por pedido existente (10 s), 10 consultas por minuto por IP y 60 globales; sin turno, mensaje neutro |
| Durante un abuso, el límite global deja a un comprador real con el mensaje neutro | El pago se confirma igual por el aviso y el Cron (etapa B); el estado nunca se toma de la dirección |
| `MP_COLLECTOR_ID` que no corresponde al token | Ningún pago se valida (nadie recibe acceso); se detecta con `scripts/verify-mp-account.mjs`, obligatorio antes de publicar |
| Cupones o descuentos de Mercado Pago, o cuotas con interés, **no validados en una prueba real**: si cambian `transaction_amount`, un pago legítimo no coincide con el total del pedido | Falla del lado seguro: el pago queda no válido, sin acceso y con `needs_review` para revisarlo a mano (con el panel de la etapa E; antes, solo en la base). Se verifica en F o en la compra real de G (sección 11) |
| La etapa A sola no confirma pagos sin retorno del comprador ni pagos aprobados después (por ejemplo, `in_process`) | No se publica antes de completar las etapas siguientes: avisos y Cron (B), entrega y email (C y D) y verificaciones de producción (G) |
| Falla de arranque `0xC0000409` sin resolver | Se informa en cada corrida de pruebas; no se da por resuelta |
| Hallazgo menor (etapa B1): volver a consultar un pago **sin cambios** actualiza su `updated_at`, así que esa columna indica la última consulta y no el último cambio | Se acepta por ahora y **no se modifica la implementación**. El historial real de cambios está en `payment_events`, y el estado, el acceso y la agenda no se ven afectados |

## 16. Acciones manuales de Joaquín

| Cuándo | Acción | Obligatoria |
|---|---|---|
| Antes de probar la etapa A a mano | Agregar `MP_COLLECTOR_ID=<número de la cuenta de prueba>` a `.dev.vars` (el número figura en el panel de Mercado Pago, en los datos de la aplicación de prueba) y ejecutar `node scripts/verify-mp-account.mjs` | Sí: sin esa variable la tienda local no inicia pagos |
| Antes de la prueba local del Cron (etapa B1, tarea 9) | Agregar `MP_ACCESS_TOKEN` y `MP_COLLECTOR_ID` de la cuenta vendedora de prueba a `admin/.dev.vars`. Son los mismos valores que en `.dev.vars` de la tienda. Claude no abre ese archivo; se verificó solo con `scripts/verify-mp-account.mjs`, con autorización puntual | **Hecho el 18 de noviembre de 2026** (coinciden; cuenta de prueba `test_user`, MLA) |
| Antes de B2, solo con el plan gratuito | Decidir el plan de Cloudflare; si es el gratuito, `wrangler login` en el navegador y autorizar el Worker y la D1 temporales de la medición de CPU (se confirma el procedimiento antes de pedirlo) | Sí para medir con el plan gratuito; no con el plan pago |
| Antes de probar la etapa C a mano | Agregar `ACCESS_TOKEN_SECRET` (al menos 32 bytes al azar, por ejemplo con `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`) a `.dev.vars`. Lo hace Joaquín; Claude no lo genera ni lo lee. Las pruebas automáticas usan un secreto sintético propio | **Hecho el 21 de noviembre de 2026**, en `.dev.vars` de la tienda; se comprobó por su efecto, sin leer el archivo (sección 11). En `admin/.dev.vars` no hace falta hasta la etapa E |
| Antes de D | Elegir proveedor de email y aprobar su costo (Claude presenta opciones con precios) | Sí |
| Antes de F | Crear la clave secreta de avisos en la aplicación de prueba de Mercado Pago y cargarla en `.dev.vars` (`MP_WEBHOOK_SECRET`) | Sí |
| En F | Una sesión de unos 45 minutos: iniciar sesión con la cuenta compradora de prueba y pagar en las pestañas que abre Claude | Sí (la parte del modo binario es opcional) |
| En F | Autorizar un reembolso de prueba por la API del sandbox | Opcional, recomendado |
| Antes de G | Cargar los registros DNS del proveedor de email | Sí |
| En G | Elegir el dominio o subdominio de la tienda | Sí |
| En G | `wrangler login` (si no se hizo en B); aprobar costos si Cloudflare pide un medio de pago (R2, Access) o el plan pago | Sí |
| En G | Cargar las credenciales de producción de Mercado Pago, su clave de avisos y `ACCESS_TOKEN_SECRET` con `wrangler secret put`, y `MP_COLLECTOR_ID` de producción | Sí |
| En G, antes de publicar | Ejecutar `node scripts/verify-mp-account.mjs` con el token y el `MP_COLLECTOR_ID` de producción (como variables de entorno o con `--vars-file=ruta`); tiene que decir "coinciden" | Sí |
| En G | Revisar y aprobar los textos legales (Claude redacta el borrador) | Sí |
| En G | Una compra real de bajo monto y, si querés, su reembolso | Sí la compra; opcional el reembolso |
| Sin fecha | Consultar al soporte de Mercado Pago quién recibe el dinero en `charged_back` con `settled` y `reimbursed` | Opcional |
| Cuando quieras | Capturas de Ipanema para el ajuste visual | Opcional |

Todo lo demás lo hace Claude: código, migración, pruebas, túnel, consultas de solo lectura al sandbox, borradores legales y, con autorización en cada paso, los recursos de Cloudflare y el despliegue.
