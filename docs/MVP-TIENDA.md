# MVP de JFitness Store: vender y entregar productos digitales

Alcance aprobado por Joaquín el 14 de noviembre de 2026 y cerrado el 15 de noviembre de 2026, para publicar la tienda lo antes posible. Reemplaza, para el lanzamiento, al diseño ampliado del paso 12 ([docs/DISENO-PASO-12-AMPLIADO.md](DISENO-PASO-12-AMPLIADO.md)), que queda pospuesto como referencia.

Es un documento de diseño. **Estado al 17 de noviembre de 2026:** la etapa A (confirmación de pagos desde el retorno) está implementada y probada en local, con pruebas automáticas y una prueba de punta a punta en el sandbox de Mercado Pago (sección 11), pendiente de cierre formal. **Al 18 de noviembre**, la etapa B1 (avisos firmados y Cron de reconciliación) está implementada con pruebas locales, y su prueba local contra el sandbox se hizo el 18 y el 19 de noviembre (sección 11); falta la etapa B2 (CPU real). **Al 19 de noviembre**, la etapa C (acceso y descargas, sin `/mis-compras`, que pasó a D) está implementada con pruebas locales y la migración `0006` aplicada en local; **al 21 de noviembre**, su prueba manual con el secreto real está completada (sección 11). **Al 23 de noviembre**, de la etapa D está hecho **D1**: el diseño aprobado (sección 7) y su esquema, con las migraciones `0007` y `0008` aplicadas en local (sección 10). **Al 24 de noviembre**, D2.1 (núcleo de envío), D2.2 (email al confirmar el pago y reintentos desde el Cron) y D2.3 (`/mis-compras`) están implementadas con pruebas locales contra Resend simulado, y **D2.4, la prueba real con Resend, se completó el 24 de noviembre** (sección 11): **la etapa D está cerrada**, sin commit todavía. **Al 26 de noviembre**, la etapa E (panel mínimo con Cloudflare Access) está implementada con pruebas locales y la migración `0009` aplicada en local; la verificación real de Access, con la cuenta de Cloudflare, queda para la etapa G (sección 8). **Las etapas F y G no están implementadas:** no hay verificaciones de producción. La etapa A sola **no habilita publicar la tienda**. Cada etapa (A a G, sección 13) se implementa con su propia aprobación. Ninguna etapa publica la tienda ni genera costos sin autorización.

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
| Email de acceso | Tomar el envío y leer su contenido (un batch) + proveedor + resultado | El estado del email (sección 7) |
| Crear el email de acceso de un pedido pagado que no lo tiene | Un batch | El envío pendiente con su contenido cerrado |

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
- **Prioridad de los pagos (etapa D2.2):** cada corrida hace primero la reconciliación y después, en la misma invocación, la fase de emails, que solo usa las llamadas que la reconciliación dejó libres de las 47 y la misma hora límite. Si la reconciliación usa todo el presupuesto o termina después de la hora límite, los emails esperan a la corrida siguiente.
- **Tiempo:** una unidad solo empieza antes de la hora límite de la corrida, 10 minutos desde su inicio.
- **Timeouts por llamada:** **10 segundos en Mercado Pago y 15 segundos en el proveedor de email** (diseño aprobado de la etapa D), con `AbortSignal.timeout` ([src/lib/mercadopago.ts](../src/lib/mercadopago.ts) y [src/lib/email.ts](../src/lib/email.ts)). D1 tiene el límite de 30 segundos que documenta Cloudflare.

**Duración, recalculada en la etapa D2.2** (antes decía 70 segundos por unidad y 11 minutos y 10 segundos por corrida, con 10 segundos para el email y sin contar el batch que libera las reservas):

| Unidad | Peor caso |
|---|---|
| Un pago de la bandeja | 10 s (Mercado Pago) + 30 s (batch) + 30 s (anotar el intento) = 70 s |
| Reverificar un pago, una página de búsqueda, un cierre de preferencia | 10 s + 30 s = 40 s |
| Email de acceso | 30 s (tomar y leer, un batch) + 15 s (Resend) + 30 s (guardar el resultado) = 75 s |
| Crear un email de acceso | 30 s |

Peor corrida: la última unidad de la reconciliación empieza justo antes de los 10 minutos y dura 70 s, y después el batch que libera las reservas tarda hasta 30 s: **termina antes de 11 minutos y 40 segundos**. En ese caso la fase de emails no empieza, porque ya pasó la hora límite. Si la reconciliación termina antes, el último email empieza antes de los 10 minutos y termina antes de 11 minutos y 15 segundos. Las dos cuentas quedan dentro de los 15 minutos que permite Cloudflare. **No es una garantía**: si Cloudflare corta la corrida, no queda nada a medias y la siguiente retoma.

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
- **Cada descarga** verifica la credencial, que el pedido esté `paid` y que el ítem no esté bloqueado; sirve el PDF actual desde el depósito de PDFs (Workers KV desde el 28 de noviembre de 2026; antes, R2) y suma `download_count`.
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
- **Revocación:** `revokeAccess` (incrementar `access_version`). Desde la etapa E3 el panel tiene el botón de revocar y el bloqueo y desbloqueo de ítems (sección 8).

### Almacenamiento de PDF y portadas: Workers KV (28 de noviembre de 2026)

- **Decisión de la etapa G:** empezar con Cloudflare Free y sin cargar un medio de pago. R2 exige activar una suscripción aunque solo se use su nivel gratuito, así que los PDF y las portadas pasan a **Workers KV**, incluido en Workers Free. **Reemplaza a R2**, que ya no se usa ni hace falta activar.
- **Bindings, los mismos en los dos Workers** (`wrangler.jsonc` y `admin/wrangler.jsonc`):
  - `FILES`: los PDF, con claves `products/<uuid>.pdf`. Solo los leen el panel y el módulo de descargas.
  - `MEDIA`: las portadas, con claves `covers/<uuid>.<ext>`. Guardan su tamaño como metadato; el tipo sale siempre de la extensión del nombre.
  - Son dos namespaces distintos. **Creados en Cloudflare el 29 de noviembre de 2026** (sección 11), con los `id` reales en las dos configuraciones: `FILES` → `2e54cdbda7584fc9b3d107b2797e1119` y `MEDIA` → `22deffdd6762457ab1e3a5799f7f3693`.
- **Qué no cambió:**
  - la columna `product_files.r2_key`, que conserva su nombre (regla de no renombrar) y guarda la clave de KV;
  - la autorización de descargas (`ENTITLED`), el contador de descargas y la publicación;
  - el límite de 20 MB por PDF;
  - el orden "guardar primero, base después" y el borrado o la anotación de archivos huérfanos ante una falla.
- **Cómo se lee y se escribe:** el PDF se guarda por partes (stream de largo fijo) y se entrega por partes. El `content-length` de la descarga sale de `size_bytes`, el tamaño verificado al subir.
- **Límites gratuitos de KV que importan** ([límites de KV](https://developers.cloudflare.com/kv/platform/limits/), [precios de KV](https://developers.cloudflare.com/kv/platform/pricing/), consultados el 28 de noviembre de 2026):

  | Límite | Plan gratuito | Efecto en JFitness |
  |---|---|---|
  | Almacenamiento total | 1 GB | El más ajustado: las versiones anteriores se conservan, así que el espacio crece con cada reemplazo |
  | Tamaño de un valor | 25 MiB | Entra un PDF de hasta 20 MB |
  | Lecturas | 100.000 por día | Cada descarga y cada vista de una portada es una lectura |
  | Escrituras | 1.000 por día | Cada subida de PDF o portada es una escritura |

  Los límites diarios se reinician a las 00:00 UTC.

  **Por qué hoy no hay cargos:** la cuenta no tiene tarjeta ni otro medio de pago, ni suscripciones o servicios pagos activados. Esa es la condición que evita cargos en la configuración actual: sin ella, al pasar un límite gratuito la operación de KV falla con error en lugar de facturarse. Las cuotas gratuitas **no** son una garantía permanente. Si se agrega un medio de pago, se activa una suscripción o un plan pago, o Cloudflare cambia sus condiciones de facturación, hay que volver a revisar este comportamiento.
- **Consistencia eventual:** un cambio puede tardar 60 segundos o más en verse en otras ubicaciones de la red de Cloudflare ([cómo funciona KV](https://developers.cloudflare.com/kv/concepts/how-kv-works/)).
  - **Efecto:** justo después de subir un PDF nuevo, una descarga en otra ubicación puede responder "no disponible" durante un rato. No se entrega nada ni se cuenta la descarga, y el comprador puede reintentar.
  - **Lo que no puede pasar:** que se entregue una versión vieja o un archivo de otro producto. Cada versión usa una clave nueva y la base decide cuál es la actual.
  - **Recomendación:** esperar unos minutos entre subir un PDF o una portada y publicar el producto.
- **Versiones anteriores:** se conservan, como antes. **Todavía no hay una política automática de limpieza.** Si el almacenamiento se acerca a 1 GB, la limpieza se decide aparte, con aprobación.
- **Estado de la validación:**
  - **Código probado en local:** pruebas específicas 80 de 80 (sección 11).
  - **Sin validar:** el comportamiento con los namespaces reales, creados el 29 de noviembre y todavía vacíos, en el entorno privado. Falta medir la demora real de propagación, confirmar la subida de un PDF de 20 MB a KV real y confirmar si el runtime junta el archivo en memoria dentro de `put`.

### Entorno privado de producción (etapa G, momento 3; implementado en local el 30 de noviembre de 2026, sin desplegar)

**Cierre privado de la tienda** ([src/lib/private-store.ts](../src/lib/private-store.ts), llamado desde [src/middleware.ts](../src/middleware.ts) antes de cualquier lectura de D1):
- **Reemplaza a la regla del WAF.** La documentación de Cloudflare no demuestra que las reglas del WAF corran antes de un Worker en un dominio propio, y el WAF no cubre `*.workers.dev` ni las URL de versión.
- **Fuera de `127.0.0.1` o `localhost`, la tienda responde 404** (`noindex`, `no-store`, sin leer la base), salvo en tres casos:
  - `TIENDA_PUBLICA` vale exactamente `si`. Es la decisión de lanzar.
  - La cookie `jf_privado` trae exactamente `TIENDA_PRIVADA_CLAVE`: un secreto del servidor, de al menos 32 caracteres, comparado en tiempo constante.
  - Es `POST /api/mp/aviso`, exacto. Esa ruta sigue exigiendo la firma, así que la excepción no abre nada más.
- **Falla del lado seguro:** sin el secreto, o con uno más corto, no entra nadie.
- **La tienda no crea la cookie:** no hay ninguna ruta para eso. La carga Joaquín una vez, en Chrome, desde DevTools → Application → Cookies → `https://jotafitness.com.ar`:
  - nombre `jf_privado`, valor = la clave, `Path=/`;
  - **`Secure`** y **`HttpOnly`** marcados, así ningún script de la página la puede leer;
  - **`SameSite=Lax`**, no `Strict`: con `Strict`, el navegador no la manda al volver de Mercado Pago (`/compra/...`), y ese retorno daría 404.
- **El secreto no sale en las respuestas** (solo "No encontrado") **ni en los registros del código:** nada lo imprime.
  - **Workers Logs:** guarda los encabezados del pedido ([changelog](https://developers.cloudflare.com/changelog/product-group/developer-platform/23/)), y su documentación no dice si oculta la cookie. Los Tail Workers sí la ocultan (*"REDACTED"*).
  - **Por eso la tienda se despliega desde el primer momento sin registros de invocación ni trazas:** `observability.logs.invocation_logs: false` y `traces.enabled: false`. Solo se guardan los `console.log` del código, que no imprimen encabezados ni secretos. El build de producción falla si cambia esto.
  - **El costo:** se pierde el CPU de cada invocación de la tienda en los registros. Quedan las métricas del Worker: percentiles de CPU, pedidos y errores, sin encabezados. El panel conserva sus registros de invocación, porque el Cron no recibe pedidos ni cookies.
  - Al lanzar, la clave deja de usarse.
- **`TIENDA_PUBLICA` no tiene ningún valor por defecto:**
  - no está en `wrangler.jsonc`;
  - el build de producción falla si la configuración tiene `vars`;
  - en local la tienda no se cierra.

  Abrir la tienda exige cargarla explícitamente como secreto de Cloudflare (`wrangler secret put TIENDA_PUBLICA`, valor `si`).
- **En local no aplica:** `wrangler dev`, `astro dev` y las pruebas usan `127.0.0.1` o `localhost`. Por el túnel de `cloudflared` sí aplica.
- **Los archivos estáticos siguen siendo públicos** (`/img`, `/js`, `/_astro`, el favicon): los sirve Cloudflare sin pasar por el Worker. Son solo archivos del diseño. No se usa `run_worker_first`.

**Configuración de los Workers:**
- **Tienda:** la única dirección es el dominio propio `jotafitness.com.ar` (`routes` con `custom_domain`), con `workers_dev: false`, `preview_urls: false` y `observability` activado solo para los `console.log` (sin registros de invocación ni trazas).
- **Panel:** se despliega solo para el Cron, sin rutas, con `workers_dev: false`, `preview_urls: false` y `observability`. Sin `AUTH_MODE` responde 403 a todo. **Reemplaza al diseño anterior** con `admin.jotafitness.com.ar` detrás de Access, que necesitaba un medio de pago.
- **`wrangler dev` con la configuración de la tienda** se usa con `--infer-origin-from-routes=false`. Si no, el Worker ve el dominio en lugar de `127.0.0.1`. El harness de las pruebas ya lo pasa. `astro dev` no lo necesita: se comprobó el 30 de noviembre que ve `127.0.0.1` y `localhost`.
- **ID solo locales:** en local, Wrangler usa `preview_database_id` y `preview_id` si existen.
  - **Valores:** los dos `wrangler.jsonc` los tienen con los marcadores anteriores (`00000000-…` y `…0001`, `…0002`), así `wrangler dev`, `astro dev` y `d1 --local` siguen usando la base y los KV de trabajo.
  - **Por qué:** con los ID reales, el simulador abría una base vacía y `astro dev` respondía 500.
  - **Dónde no se usan:** el despliegue no los usa, y el perfil de operación no los tiene, porque sus bindings remotos los preferirían.

**Operación local del panel** (`npm run admin:operacion`, con [admin/wrangler.operacion.jsonc](../admin/wrangler.operacion.jsonc)):
- **Cómo corre:** el código corre en `127.0.0.1` y lee y escribe la **D1 y los KV de producción** con bindings remotos. Requiere la sesión de Wrangler.
- **El perfil fija `OPERACION_LOCAL` y `AUTH_MODE=local` en su propia configuración,** así no depende de acordarse de activarlos. No tiene Cron ni direcciones públicas.
- **Credenciales:** el lanzador ([scripts/admin-operacion.mjs](../scripts/admin-operacion.mjs)) carga `admin/.dev.vars.operacion` con `--env-file` y **ruta absoluta**. Wrangler resuelve una ruta relativa desde `admin/`, y con `--env-file` no lee `admin/.dev.vars`.
- **Cómo se crea el archivo:** Joaquín ejecuta, en su terminal, `npm run admin:setup -- --operacion` ([scripts/admin-setup.mjs](../scripts/admin-setup.mjs)).
  - Pide el email y genera una contraseña al azar, que se muestra **una sola vez**. La sal, el hash y el secreto no se muestran.
  - Escribe **solo** `admin/.dev.vars.operacion`. En este modo nunca lee ni toca `admin/.dev.vars`.
  - No sobrescribe un archivo existente. Para generar credenciales nuevas: `npm run admin:setup -- --operacion --reset`.
  - El archivo queda ignorado por Git (`.dev.vars*`).

  | Variable | Para qué |
  |---|---|
  | `LOCAL_DEV_MARKER` | Valor fijo `jfitness-local-only`. Con `AUTH_MODE=local` y el host `127.0.0.1`, habilita el modo local |
  | `ADMIN_EMAIL` | El único email que puede iniciar sesión |
  | `ADMIN_PASSWORD_SALT` | Sal al azar (16 bytes) del hash de la contraseña |
  | `ADMIN_PASSWORD_HASH` | PBKDF2-SHA256 de la contraseña; la contraseña no se guarda |
  | `SESSION_SECRET` | Firma las cookies del panel. Es nuevo, independiente del de `admin/.dev.vars` |

  No lleva `AUTH_MODE` ni `OPERACION_LOCAL`, que los fija la configuración, ni credenciales de Mercado Pago, Resend o `ACCESS_TOKEN_SECRET`: con alguna de ellas el panel no responde.
- **Cómo se inicia:**
  1. Desde la carpeta del proyecto, `npm run admin:operacion`.
  2. En la salida de Wrangler tienen que aparecer `OPERACION_LOCAL ("preparacion")` y `AUTH_MODE ("local")`, `DB`, `FILES` y `MEDIA` como remotos, la dirección `http://127.0.0.1:4323` y ningún Cron.
  3. Ver `http://127.0.0.1:4323/login` no escribe nada. **Iniciar sesión sí escribe en la D1 de producción** (`admin_sessions`, `admin_audit_log` y, si falla, `admin_login_attempts`).
  4. Se cierra con `Ctrl+C`.
- **Con `OPERACION_LOCAL`:**
  - toda acción sobre pedidos (reenviar, revocar, bloquear o desbloquear ítems, restituir) responde 403 antes de leer el formulario, y queda en la auditoría. Se decide por una marca (`orders: true`) en cada ruta, no por el texto de la dirección, y una prueba de lista cerrada obliga a clasificar toda ruta `POST` nueva;
  - el Cron no corre aunque se pida;
  - si en el entorno aparece `MP_ACCESS_TOKEN`, `RESEND_API_KEY` o `ACCESS_TOKEN_SECRET`, el panel no responde nada (500).
- **Qué escribe en producción cada operación permitida:**

  | Operación | Escribe en | ¿Reversible? |
  |---|---|---|
  | Ver páginas, pedidos, avisos y emails; descargar un PDF desde el panel | Nada (solo lectura) | — |
  | Iniciar y cerrar sesión | D1 (`admin_sessions`, `admin_login_attempts`, `admin_audit_log`) | Operativo; la auditoría no se borra |
  | Crear un producto | D1 (`products` y auditoría) | **No se puede borrar**: solo archivarlo |
  | Editar un producto | D1 | Sí, editándolo de nuevo |
  | Publicar, despublicar, archivar y restaurar | D1 | Sí |
  | Subir o reemplazar la portada | KV `MEDIA` y D1 | La anterior **se borra** de KV al reemplazarla |
  | Quitar la portada (solo de un no publicado) | KV `MEDIA` (borra) y D1 | No: hay que volver a subirla |
  | Subir un PDF | KV `FILES` y D1 (`product_files`) | **No**: toda versión se conserva para siempre y ocupa parte del 1 GB |

  D1 se puede restaurar a un momento anterior con Time Travel (7 días en el plan gratuito). KV no tiene historial.

**Build de producción** (`npm run build:produccion`, [scripts/build-produccion.mjs](../scripts/build-produccion.mjs)). **No despliega.** Hace lo siguiente:
1. Exige el árbol de trabajo limpio. `--borrador` permite revisar con cambios, pero marca el resultado como no apto para desplegar.
2. Compila en una copia aislada del commit (`git worktree`), sin `.dev.vars` ni `.env` y con un entorno sin credenciales.
3. Falla si `dist/` tiene un `.dev.vars*`, un `.env*` o un texto con forma de credencial.
4. Compara `dist/server/wrangler.json`, `admin/wrangler.jsonc` y el perfil de operación con lo que exige esta sección.
5. Hace `wrangler deploy --dry-run` de los dos Workers con `--config` explícito.

El despliegue nunca usa `.wrangler/deploy/config.json`. Las compilaciones de las pruebas ahora lo dejan como estaba.

El 30 de noviembre ese puntero apuntaba a una carpeta de pruebas borrada, y un `wrangler deploy` manual desde la raíz fallaba ("does not exist"): un fallo seguro. **No se debe desplegar con `wrangler deploy` a secas ni después de `npm run build`.** Ese build vuelve a copiar `.dev.vars` a `dist/` y deja un puntero válido.

## 7. Email

**Estado:** diseño aprobado del 22 al 23 de noviembre de 2026. **D1** (esquema, migraciones `0007` y `0008`) está aplicada en local. De **D2**, están implementados con pruebas locales el núcleo de envío (**D2.1**, 23 de noviembre), su integración con la confirmación de pagos y el Cron (**D2.2**, 24 de noviembre) y `/mis-compras` (**D2.3**, 24 de noviembre); y la prueba real con Resend (**D2.4**, 24 de noviembre) está completada: la etapa D está cerrada. Lo que sigue describe cómo funciona; lo que todavía no existe está marcado.

- **El pago y el acceso nunca dependen del email.** Primero se confirma el pago (batch); después el envío corre aparte (`waitUntil`). Un fallo solo queda registrado en el envío.
- **Fuente de verdad: `email_log`** (migraciones `0007` y `0008`). Cada fila es un **envío lógico**: el email de acceso automático de un pedido (`acceso`, uno por pedido) o una respuesta de `/mis-compras` (`recuperacion`). Guarda estado, reserva, intentos, clase de error y fechas; `email_log_orders` guarda qué pedidos lleva y con qué `access_version` se firma cada enlace. **Las columnas `orders.email_*` de `0005` (`email_status`, `email_send_key`, `email_attempts`, `email_last_error`, `email_claimed_at`, `email_sent_at`) quedan sin uso y no son la fuente de verdad.** Nunca se guardan emails en claro, credenciales, enlaces, cuerpos ni respuestas del proveedor.
- **Proveedor: Resend**, plan gratuito (3.000 emails por mes, 100 por día), elegido el 22 de noviembre de 2026. Para las pruebas se usa su remitente de prueba, que solo entrega a la dirección de Joaquín; el dominio propio es de la etapa G. El seguimiento de clics queda desactivado (en Resend lo está por defecto): reescribir los enlaces haría pasar la credencial por un tercero.
  - **Dominio de envío (etapa G, momento 1, 27 de noviembre de 2026):** `mail.jotafitness.com.ar`, verificado en Resend (Forge en estado Ready), región `sa-east-1` (São Paulo), con el seguimiento de clics y de aperturas desactivado y sin subdominio de seguimiento. El detalle de los registros está en la sección 11.
  - No existe un buzón de recepción para este dominio. Por lo tanto, no está habilitada la recepción de respuestas de compradores. El contacto se indica en el cuerpo del email; agregar un `Reply-To` queda pendiente y requiere un cambio de código.
  - `EMAIL_FROM` sigue con el remitente de prueba en `.dev.vars`. El remitente de `mail.jotafitness.com.ar` se carga en los secretos de producción (momentos 3 y 4).
- **Contenido inmutable:** los pedidos de un envío se cargan y se **cierran** (`content_sealed_at`, `order_count`) en el mismo batch que lo crea. Después del cierre no se pueden agregar, cambiar ni borrar, y un envío sin cerrar no se reserva ni se envía. Si antes de un intento algún pedido del envío dejó de tener derecho a descargar o cambió su `access_version`, el envío completo se cancela: **nunca se manda un enlace inválido**.
- **Reserva sin envíos simultáneos:** cada intento toma el envío con una sola sentencia y un `lease_id` nuevo, por 10 minutos; solo quien lo toma envía, y el cierre exige ese mismo `lease_id`, así que un proceso viejo nunca cierra una reserva nueva.
- **Idempotencia:** cada envío lógico tiene su clave (`send_key`), creada una sola vez y repetida en todos sus reintentos. Resend descarta un duplicado con la misma clave solo **dentro de sus 24 horas**. **La garantía es de entrega al menos una vez, no exactamente una vez:** si el resultado de un intento fue incierto (respuesta perdida o proceso cortado) y el reintento llega después de esas 24 horas, el comprador puede recibir el email dos veces, con el mismo enlace y sin efecto en pagos ni pedidos.
- **Reintentos** (solo emails de acceso, desde el Cron): en las primeras 24 horas a los 15 y 30 minutos y a 1, 2, 4 y 8 horas; después una vez por día, hasta 7 días (`agotado`). Cada espera se cuenta desde el intento fallido, y un intento se programa solo si cae dentro de los 7 días desde que se creó el envío. Así, un envío que falla siempre hace **13 intentos**: el último, a las 159 horas y 45 minutos (unos 6 días y 16 horas); el siguiente caería después de los 7 días, por lo que queda `agotado` sin un intento justo al cumplirse ese plazo. Las recuperaciones no se reintentan: quien la pidió puede volver a pedirla.
- **Clasificación de errores del proveedor:**
  - **`direccion`** (rechazo definitivo del destinatario): `rechazado`, sin más reintentos automáticos;
  - **`autenticacion`, `configuracion` y `limite`**: problemas de la cuenta, la configuración o la cuota; pausan los envíos de esa corrida y se reintenta más tarde;
  - **`temporal` e `incierto`**: errores del servidor, de red o una respuesta perdida; se reintenta con la misma clave.
- **Fecha de corte del email de acceso automático (etapa D):** `2026-11-23 18:34:26` (UTC). La guardó la migración `0007` en `email_settings.access_emails_since` al aplicarse en la base local, y está protegida contra cambios y borrado.
  - **Quiénes reciben el email automático:** solo los pedidos con `paid_at` igual o posterior a la fecha de corte. La comparación usa `datetime()` en los dos lados; un `paid_at` vacío no entra.
  - **Pedidos anteriores:** los 4 pedidos pagados antes de esa fecha, todos de pruebas, quedan excluidos del email automático y **no se modificaron**. Pueden recuperar el acceso por `/mis-compras` (etapa D2.3): la recuperación no usa la fecha de corte.
  - **En producción (G):** la migración se aplica sobre una base sin pedidos, y su fecha de corte será la de ese momento.
- **Límites de `/mis-compras`, en dos capas:**
  - **Solicitudes** (`recovery_requests`, cuentan las **admitidas**, en una sola sentencia atómica): 3 por hora y 5 cada 24 horas por email, 10 por hora por IP y 60 por hora en total. La respuesta es siempre la misma, exista o no el email, y la búsqueda y el envío corren después de responder.
  - **Envíos de recuperación** (`email_log`, cuentan los envíos lógicos **creados**, cualquiera sea su resultado, en la misma sentencia que los crea): 20 cada 24 horas y 5 por hora. Una solicitud sin pedidos con derecho a descargar no crea ningún envío. Sin cupo, queda un registro `omitido`.
- **Prioridad de los emails de compra:** un envío de recuperación nuevo se crea solo si en las últimas 24 horas se crearon o intentaron menos de 80 envíos en total. **Los emails de acceso de compras aprobadas nunca se bloquean por ese umbral ni por ningún otro límite de la aplicación**; su único límite es la cuota del proveedor, y si se alcanza se reintentan después.
- **Recuperación:** un solo email con hasta 20 enlaces individuales, del pedido más reciente al más antiguo, firmados con la `access_version` actual de cada pedido. Cada recuperación es un envío lógico propio, con su clave y su registro, independiente del email automático de compra.
- **Reenvíos (etapa E3, migración `0009`):** un reenvío administrativo es siempre un envío lógico **nuevo**, de tipo `reenvio`, sin modificar ni borrar los registros originales. Lleva el enlace de la `access_version` actual, va a la dirección del pedido y no se reintenta solo: si falla, se puede volver a reenviar (sección 8).
- **Sin duplicar entregas ni cobros:** el email solo lleva enlaces; no cambia pagos ni pedidos.

### Cómo quedó en las etapas D2.1 y D2.2

- **Núcleo** ([src/lib/email.ts](../src/lib/email.ts)):
  - crear el envío de acceso y cerrar su contenido en un solo batch;
  - tomar el envío y leer su contenido en otro;
  - mandarlo a Resend con `Idempotency-Key` igual a `send_key` y un tope de 15 segundos;
  - guardar el resultado solo con el mismo `lease_id`.
- **Clasificación de las respuestas de Resend** (su página de errores, consultada el 23 de noviembre):
  - 400 `validation_error` y 422: `contenido`, rechazado sin reintentos;
  - 400 `invalid_idempotency_key`, 403 `validation_error` (remitente o dominio sin verificar), 404, 405 y 409 `invalid_idempotent_request`: `configuracion`;
  - 401 y los demás 403: `autenticacion`;
  - 429: `limite`;
  - 409 `concurrent_idempotent_requests`, sin respuesta, tiempo agotado y un 2xx sin un `id` válido: `incierto`;
  - 5xx y los demás 409: `temporal`.
  - **Sin `direccion` por parte de Resend:** no tiene un error inmediato para un destinatario inexistente; los rebotes llegan después, por webhooks, que quedan fuera del MVP. `direccion` solo se usa si la dirección guardada del pedido no es válida.
  - **Forma del cuerpo de error:** no está documentada. Se usa su campo `name` si tiene forma de tipo de error y, si no, el código HTTP. **Sigue sin confirmar:** la prueba real (D2.4) solo recorrió un envío exitoso.
- **Al confirmar un pago** (el retorno y el aviso, [src/pages/compra/[resultado].astro](../src/pages/compra/[resultado].astro) y [src/pages/api/mp/aviso.ts](../src/pages/api/mp/aviso.ts)):
  - si el pedido quedó `paid`, el email corre dentro de `waitUntil`, después de guardar la confirmación;
  - la respuesta no lo espera y nada de lo que muestra depende de él;
  - `confirmPayment` no cambió.
- **Sin configuración de email** (`RESEND_API_KEY`, `EMAIL_FROM`, `STORE_URL` y `ACCESS_TOKEN_SECRET`) no se crea ni se manda nada, y el pago sigue igual. Cuando la haya, el Cron crea los envíos que falten.
- **En el Cron** ([src/lib/email-queue.ts](../src/lib/email-queue.ts)), después de la reconciliación y con lo que sobre del presupuesto (secciones 5 y 9):
  1. cierra las recuperaciones trabadas;
  2. crea el email de acceso de los pedidos pagados desde la fecha de corte que no lo tienen (el retorno o el aviso no llegaron a crearlo, o el pago lo confirmó el mismo Cron);
  3. reintenta los envíos vencidos, incluidos los que quedaron `enviando` con la reserva vencida.

  Un error de cuota, de clave o de configuración pausa la fase hasta la corrida siguiente.
- **Recuperación trabada:** si una recuperación queda `enviando` con la reserva vencida (el proceso murió), el Cron la cierra como `fallido` con clase `incierto` y código `reserva_vencida`. No se reintenta.
- **Reenviar desde el panel:** etapa E3 (sección 8). El Cron nunca reintenta un reenvío; uno trabado en `enviando` lo cierra como incierto y uno que nunca se tomó, como fallido sin intento.

### Cómo quedó en la etapa D2.3: `/mis-compras`

- **Página** ([src/pages/mis-compras.astro](../src/pages/mis-compras.astro)):
  - un formulario con el email; Astro rechaza los envíos de otro sitio (`security.checkOrigin`);
  - un formato inválido se informa sin decir nada sobre si el email tiene compras;
  - con un email válido, la respuesta es **siempre** la misma redirección 303 a `/mis-compras?enviado=1`, sin cookies, exista o no el email y entre o no en los límites;
  - todo lo demás corre después de responder, dentro de `waitUntil`;
  - la página lleva los encabezados privados (`no-store`, `noindex`, sin referer).
- **Lógica** ([src/lib/recovery.ts](../src/lib/recovery.ts)), en este orden:
  1. admite la solicitud con los cuatro límites en una sola sentencia (las solicitudes de más de 48 horas se borran en el mismo batch);
  2. crea el envío en un solo batch, que decide el cupo, carga hasta 20 pedidos con derecho a descargar (del más reciente al más antiguo por `paid_at`, con su `access_version` actual) y cierra el contenido;
  3. lo intenta una vez, con la dirección solo en memoria.
- **Sin fecha de corte:** la recuperación incluye también los pedidos anteriores al email automático.
- **Hashes:** en la base quedan solo el HMAC del email (`jf-recuperacion-email:v1`) y el de la IP (`jf-recuperacion-ip:v1`), con claves derivadas de `ACCESS_TOKEN_SECRET`.
- **Enlaces:** son los de la etapa C (`/descargas#<credencial>`, canjeados por `/api/acceso`). Antes de mandar se revalidan el pago vigente y la `access_version` de cada pedido; si alguno cambió, el envío se cancela.
- **Sin reintentos:**
  - una recuperación fallida queda final;
  - el Cron solo reintenta emails de acceso, porque la dirección de una recuperación no está en la base;
  - una trabada en `enviando` la cierra el Cron como incierta (D2.2);
  - **una que sigue `pendiente` más de 10 minutos después de crearse** (el proceso murió antes de tomarla) la cierra el Cron como `fallido`, clase `temporal` y código `sin_intento`, sin intentarla: su dirección no está en la base. El cierre es una sola sentencia condicionada a `pendiente`, sin intentos y con el contenido cerrado. No toca las recientes, las tomadas (`enviando`) ni las cerradas, y dos corridas a la vez la cierran una sola vez. Va en el primer batch de la fase de emails, sin llamadas extra. Como todo envío creado, sigue contando para los cupos de recuperación de sus 24 horas (sección 7).
- **`/descargas`:** cuando el navegador no tiene compras, o recuerda las últimas 10, ofrece el enlace a Mis compras (sección 6).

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

### Cómo quedó en la etapa E: panel mínimo con Cloudflare Access

- **E1, Cloudflare Access** ([admin/src/access.ts](../admin/src/access.ts)): en producción el panel usa el modo `access`, con Access como único método de autenticación (código de un solo uso por email) y sin contraseña. En cada pedido se valida el token del encabezado `Cf-Access-Jwt-Assertion`:
  - firma RS256 con la clave del equipo que indica el `kid`, tomada de `<equipo>/cdn-cgi/access/certs`. Las claves no se fijan en el código: se guardan una hora y, ante un `kid` desconocido, se vuelven a pedir como mucho una vez por minuto;
  - `iss` igual al dominio del equipo, `aud` con el AUD de la aplicación, `exp` en el futuro, `nbf` e `iat` no en el futuro y `type` = `app`;
  - el email del token, en la lista de emails permitidos (`ADMIN_ACCESS_EMAILS`; en producción, solo el de Joaquín);
  - la dirección del pedido tiene que ser la del panel (`ADMIN_HOST`), y el Worker no se publica en `workers.dev` (`workers_dev: false`).

  Cualquier falla, o una configuración incompleta, responde 403. El registro guarda solo el motivo, nunca el token ni el email. La sesión, el CSRF y la auditoría siguen como antes: la sesión se crea a partir del email que verificó Access y solo vale para ese email. Cerrar sesión cierra también la de Access. El modo local (127.0.0.1, con contraseña) no cambió. Se basa en las páginas "Validate JWTs" y "Application token" de Cloudflare, consultadas el 26 de noviembre de 2026.
- **E2, lecturas:** pedidos (los últimos 50, con filtro por estado), el detalle de un pedido (ítems, pagos, emails e historial de pagos), pagos en revisión, avisos con 3 intentos o más sin procesar y emails no enviados (fallidos, agotados, rechazados, cancelados u omitidos por cupo). Todo dato se escapa.
- **E3, acciones de acceso:**
  - reenviar el acceso (envío lógico nuevo de tipo `reenvio`, sección 7);
  - revocar el acceso, con confirmación explícita (sube `access_version`; los enlaces anteriores dejan de valer);
  - bloquear y desbloquear un ítem, solo del mismo pedido.

  Todas van por POST con CSRF y quedan en la auditoría con el email de la sesión. Después de cada una se muestra un aviso de texto fijo.
- **E4, restitución:** implementada como se describe arriba, con confirmación explícita. El panel vuelve a consultar el pago y lo guarda como cualquier confirmación (origen `panel`); si ya no está `charged_back`, se cancela. Si sigue, un solo batch agrega el evento (con responsable, motivo de 10 a 500 caracteres y evidencia de hasta 200), el puntero del pago y el estado del pedido recalculado, y los disparadores de `0005` lo validan. No hay ninguna acción para deshacerla.
- **Contenido y categorías** no se administran desde el panel: se cargan con el seed en la etapa G.
- **Verificación real de Access:** queda para la etapa G. En E se validó con claves y tokens generados en cada prueba.

## 9. Límites de Cloudflare, presupuesto y CPU

Límites documentados ([límites de Workers](https://developers.cloudflare.com/workers/platform/limits/), [límites de D1](https://developers.cloudflare.com/d1/platform/limits/), consultados el 14 de noviembre de 2026):

| Límite | Plan gratuito | Plan pago (mínimo US$ 5 por mes) |
|---|---|---|
| Subrequests por invocación (`fetch` y llamadas a D1 o Workers KV, el almacenamiento vigente; también a R2, el almacenamiento anterior, que ya no se usa; un `db.batch()` cuenta como una) | 50 | 10.000 (consultas a D1: 1.000) |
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
| Solo pagos de la bandeja (peor caso por unidad) | 3 | 15 | 2 + 45 = 47 |
| Solo emails de acceso vencidos, sin trabajo de reconciliación | 3 | 14 | 2 (reconciliación) + 2 (fase de emails) + 42 = 46 |
| Un pedido con k pagos nuevos | 2 por página + 3 por pago | Se reparte entre corridas | Nunca más de 47 |

**Fase de emails (etapa D2.2):** fijo, 2 llamadas: un batch que cierra las recuperaciones trabadas y busca pedidos pagados sin email de acceso, y la búsqueda de los envíos vencidos. Después, 1 llamada por cada email que crea y 3 por cada intento. Solo busca los pedidos que puede crear y además intentar en la misma corrida, hasta 10, y solo los envíos vencidos que entran en lo que queda. Usa como tope lo que dejó la reconciliación, con su propio contador; las dos fases juntas nunca pasan de 47.

No hay un tamaño de lote fijo, y el avance mínimo es una unidad por corrida. Con 96 corridas por día y el peor caso por unidad, son unas 1.440 unidades diarias.

### Medición de CPU

Esperar respuestas no cuenta como CPU; lo que cuenta es procesar JSON y armar consultas. El límite gratuito es de 10 ms por invocación y **no está medido**. Hay dos pruebas distintas, las dos en la etapa B:

1. **Prueba local, automática, sin cuentas:** los escenarios de la tabla contra el simulador. Comprueba el tope de 47, el avance mínimo, las reservas, la hora límite y que una corrida cortada no pierde nada. **No mide CPU**: `wrangler dev` no aplica el límite y, dentro de un Worker, el reloj no avanza mientras se ejecuta código.
2. **Medición real en Cloudflare, solo si se usa el plan gratuito:** un Worker y una D1 temporales con la observabilidad activada (`observability.enabled`), con las respuestas de Mercado Pago simuladas en memoria con el tamaño real de las del sandbox. El CPU de cada invocación se lee del campo `$workers.cpuTimeMs` de los registros de invocación de [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) (publicado desde abril de 2025 según el [changelog](https://developers.cloudflare.com/changelog/post/2025-04-09-workers-timing/); en milisegundos enteros según [Workers Trace Events](https://developers.cloudflare.com/logs/logpush/logpush-job/datasets/account/workers_trace_events/)), con el [Query Builder](https://developers.cloudflare.com/workers/observability/query-builder/). Workers Logs registra también las invocaciones de Cron y está en el plan gratuito (200.000 eventos por día, 3 días). El panel de métricas y GraphQL solo dan percentiles agregados ([métricas](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/)), y Cloudflare documenta un margen ("rollover") por el que los percentiles altos pueden superar el límite sin errores. **No verificado** si `wrangler tail` muestra el CPU. Los recursos temporales se borran al terminar. **Criterio:** si el peor escenario supera 5 ms (la mitad del límite), se reduce el presupuesto o se decide el plan pago, con aprobación de su costo. Con el plan pago, alcanza con la prueba local y la observación en la etapa G.

**Peticiones HTTP de la tienda,** peor caso en llamadas: aviso unas 7 (bandeja, `getPayment`, batch y email), retorno unas 7, canje del enlace 2, descarga 2 (D1 y Workers KV, el almacenamiento vigente; hasta el 28 de noviembre de 2026 era R2, el almacenamiento anterior), `/mis-compras` unas 5 (un solo email con todos los enlaces). El CPU de las páginas de Astro tampoco está medido; se mide en la etapa G o junto con la medición real del Cron.

**Cron Triggers:** el MVP usa **uno** (en el Worker del panel, `*/15 * * * *`). El plan gratuito permite 5 por cuenta; los que ya existan en la cuenta de Joaquín se revisan antes de crear el nuestro. 96 corridas por día no se acercan al límite de 100.000 pedidos diarios.

## 10. Base de datos: migraciones `0005` a `0009`

`0005` es una sola migración. `orders` se reconstruye con la estrategia verificada el 14 de noviembre (sección 11): copia temporal, borrar, crear la tabla con su nombre final, reinsertar y borrar la copia, con `PRAGMA defer_foreign_keys`. **Nunca renombrar la tabla nueva.**

| Cambio | Contenido |
|---|---|
| `orders` reconstruida | `CHECK` de estado con los valores de `0001` más `disputed` y `charged_back`, así ningún dato existente hace fallar la migración. `email_status` suma `sending`. Columnas nuevas: `access_version`, `next_check_at`, `lease_run`, `search_offset`, `preference_closed_verified_at`, `email_send_key`, `email_attempts`, `email_last_error`, `email_claimed_at`, `email_sent_at` (las `email_*` quedan sin uso desde el diseño de D: la fuente de verdad es `email_log`, sección 7). Se recrean sus índices |
| `payments` (nueva) | Solo pagos de pedidos de la tienda: `payment_id`, `order_id` (obligatorio), estado y detalle, importe, importe devuelto, moneda, `valid`, `validation_error`, `needs_review`, `review_reason`, `date_approved`, `mp_updated_at`, `next_check_at`, `lease_run`, `chargeback_restitution_event_id`, `chargeback_restitution_detail` y fechas. Disparadores que solo aceptan una restitución válida (sección 8) |
| `return_checks` (nueva) | Turnos de consulta del retorno: pedido, HMAC de la IP (IPv6 por `/64`) y fecha (sección 6) |
| `payment_events` (existente) | Solo `ADD COLUMN` (origen, tipo, importe, moneda, referencia, detalle, responsable, motivo, referencia de evidencia) y disparadores que rechazan `UPDATE` y `DELETE` |
| `payment_notifications` (nueva) | Bandeja: id (del aviso o `busqueda:<pago>`), origen, número de pago, tipo, recibido, `attempts`, `last_error`, `next_check_at`, `lease_run`, `processed_at` |
| `recovery_requests` (nueva) | Límite de `/mis-compras` por email e IP |
| `access_attempts` (migración `0006`, etapa C) | Límite del canje (`/api/acceso`): HMAC de la IP (64 caracteres, con `CHECK`) y fecha ISO. Índices `(ip_hash, attempted_at)` y `(attempted_at)`; las filas se borran a las 24 horas, con el siguiente intento |
| `email_settings` (migración `0007`, etapa D1) | Una sola fila con la fecha de corte del email de acceso automático (`access_emails_since`), fija: disparadores que rechazan cambiarla o borrarla |
| `email_log` (migración `0007`, etapa D1) | Un envío lógico por fila (`acceso` o `recuperacion`): pedido o solicitud de recuperación con el HMAC del email, clave de idempotencia, estado, intentos, reserva (`lease_id`, `lease_until`), próximo intento, clase y código de error, id del mensaje del proveedor y fechas ISO. Un solo envío de acceso por pedido (índice único parcial). Disparadores: no se borra, la identidad no cambia y un estado final no se reabre |
| `email_log_orders` (migración `0007`, etapa D1) | Pedidos de cada envío, con la `access_version` de su enlace y su posición (1 a 20). No admite cambios ni borrado |
| `recovery_requests_time` (migración `0007`) | Índice sobre `recovery_requests(requested_at)`, para el límite global de solicitudes |
| `email_log` (migración `0008`, etapa D1) | `ADD COLUMN content_sealed_at` y `order_count`, y disparadores: el envío nace abierto y se cierra una sola vez con la cantidad exacta de pedidos y posiciones 1 a N; con el contenido cerrado no entra ningún pedido; sin cierre no se reserva ni se envía; todas las fechas tienen que ser interpretables (complementa los `CHECK` de `0007`); `attempts`, `recovery_request_id`, `position`, `access_version` y `order_count` tienen que ser enteros |
| `email_log` y `email_log_orders` (migración `0009`, etapa E3) | Se reconstruyen para admitir el tipo `reenvio` (un pedido, como `acceso`, sin índice único por pedido y sin reintentos automáticos: un reenvío fallido es final). Orden, sin dejar claves foráneas colgadas: tablas nuevas sin disparadores, copia exacta de todas las filas, borrado de la hija vieja y después de la madre vieja, cambio de nombre e índices y disparadores con las reglas de `0007` y `0008`. Índice nuevo `email_log_pedido`. Los datos quedan idénticos |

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
- **23 de noviembre, en la base local: migración `0007` (etapa D1).** Se aplicó con `wrangler d1 migrations apply jfitness --local`, después de un respaldo verificado por hash (`respaldo-0007-…`).
  - **Fecha de corte:** `2026-11-23 18:34:26` (UTC) en `email_settings.access_emails_since` (sección 7).
  - **Pedidos excluidos:** los 4 pagados antes de esa fecha quedan fuera del email automático, sin cambios en sus datos; pueden recuperar el acceso por `/mis-compras` (etapa D2.3).
  - **Controles:** tablas nuevas vacías, datos comerciales sin cambios, integridad ok y 0 errores de claves foráneas.
- **23 de noviembre, en la base local: migración `0008` (etapa D1).** Se aplicó con `wrangler d1 migrations apply jfitness --local`, después de un respaldo verificado por hash (`respaldo-0008-…`).
  - **Controles:** se aplicó una vez; columnas y 9 disparadores nuevos presentes; `email_log` y `email_log_orders` vacías; la fecha de corte sin cambios; datos comerciales sin cambios; integridad ok y 0 errores de claves foráneas.
  - **Pruebas con el motor de D1 local,** sobre una copia de la base (la base real no cambió: mismos hashes antes y después): 37 comprobaciones, todas como se esperaba. Cubren el cierre de acceso y de recuperación, la recuperación omitida por cupo, la inmutabilidad del contenido cerrado, las fechas no interpretables y los valores decimales en posiciones, versiones, `attempts`, `order_count` y `recovery_request_id`. Cada rechazo se verificó por su mensaje exacto y sin cambios en las filas.
  - **Esquema:** aplicar los archivos `0007` y `0008` sobre una copia previa da exactamente el mismo esquema que la base local (95 objetos, mismo SQL).
- **23 y 24 de noviembre, etapas D2.1 y D2.2, solo con pruebas locales:** Resend simulado en `127.0.0.1`, secretos sintéticos y bases de prueba propias. La base local de trabajo no se tocó, y no se usó ninguna credencial real ni se mandó ningún email real.
  - **D2.1:** parte `email`, 20 de 20. Además se aplicaron 6 roturas temporales al núcleo y las 6 se detectaron: cierre sin `lease_id`, sin revalidar la versión, sin fecha de corte, sin `Idempotency-Key`, reserva sin vencimiento y sin revalidar el derecho a descargar.
  - **D2.2** (24 de noviembre), cada parte corrida una vez con el corredor del proyecto, todas completas y sin conexiones externas:
    - partes nuevas `email-queue` 7 de 7 y `email-worker` 3 de 3;
    - `cron` 3 de 3, con una prueba nueva;
    - `email` 20 de 20, porque cambió la reserva;
    - `payments` 18 de 18, `reconcile` 16 de 16, `notify` 3 de 3 y `checkout-return` 3 de 3.
  - **Aviso del corredor:** `email-worker` tardó 155 s, más de un tercio de su límite de 300 s. Las pruebas nuevas con la tienda compilada van a una parte nueva.
- **24 de noviembre, etapa D2.3, solo con pruebas locales:** Resend simulado, secretos sintéticos y bases de prueba propias; sin credenciales ni emails reales.
  - **Partes nuevas:** `recovery` 10 de 10 y `recovery-worker` 2 de 2.
  - **Afectadas:** `email-queue` 7 de 7, porque el Cron ya no toma recuperaciones; `downloads` 10 de 10, por el enlace a Mis compras; `store` 8 de 8, por la página nueva en `src`; y `cron` 3 de 3.
  - **Aviso del corredor:** `downloads` tardó 140 s, más de un tercio de su límite.
  - **Roturas temporales:** se aplicaron 6 a `recovery.ts` y las 6 se detectaron: sin límite por email, sin límite por IP, orden invertido, pedidos sin derecho, sin tope de 20 y sin umbral de 80. El archivo quedó idéntico (verificado por hash).
  - **Cierre de recuperaciones pendientes abandonadas** (agregado después): `email-queue` 8 de 8, con una prueba nueva; `recovery` 10 de 10, con una prueba ajustada; y `cron` 3 de 3, porque ejecuta la sentencia nueva sobre el D1 de Wrangler. Se aplicaron 3 roturas temporales (sin plazo, sin exigir `pendiente` y sin cierre) y las 3 se detectaron; el archivo quedó idéntico.
- **24 de noviembre, etapa D2.4: prueba real con Resend**, en la base local de trabajo, con la tienda (`astro dev`, `http://localhost:4321`) y el panel (`wrangler dev`, sin disparar su Cron), y la configuración de Resend verificada en los dos `.dev.vars` sin mostrar valores (remitente de prueba `onboarding@resend.dev`).
  - **Preparación:**
    - respaldo previo verificado por hash (`respaldo-d24-20261124-195559`) y huella de los datos comerciales;
    - no se creó ni se modificó ningún dato: se usaron los 2 pedidos con derecho de Joaquín, anteriores a la fecha de corte (el caso real de recuperación de pedidos anteriores);
    - antes de enviar: 0 envíos, 0 solicitudes, 0 pedidos pagados después del corte y ningún otro proceso que pudiera mandar emails.
  - **Envío:** Joaquín pidió la recuperación en `/mis-compras` con su dirección. Quedó un solo envío, `recuperacion`, `enviado`, con un intento y el `id` de Resend. Llevaba los 2 pedidos correctos, del más reciente al más antiguo: el revocado en la etapa C, con un enlace de su versión actual (2), y el otro con versión 1.
  - **Recepción y uso:** Joaquín recibió el email y abrió los 2 enlaces. Hubo 4 canjes válidos (204) y 2 descargas del PDF (200), una por pedido. El pedido revocado recuperó el acceso sin que cambiara su `access_version`.
  - **Controles finales:**
    - ningún otro envío;
    - el Cron no se disparó;
    - sin errores en los registros;
    - datos comerciales idénticos a la huella previa (pedidos, ítems, pagos, eventos, avisos, productos y archivos);
    - solo cambió lo esperado: el envío, la solicitud, los canjes y los contadores de descarga. Los 5 canjes anteriores los borró la limpieza automática de más de 24 horas del propio canje.
  - **Observación menor, sin corregir por decisión de Joaquín:** en una recuperación, `sent_at` guarda la hora de la solicitud y no la del envío real (una diferencia de milisegundos), porque `requestRecovery` usa un reloj fijo.
- **26 de noviembre, etapa E, solo en local:** sin recursos de Cloudflare, sin credenciales reales y sin ningún email real.
  - **Migración `0009` en la base local de trabajo:** respaldo previo verificado por hash (`respaldo-0009-20261127-025323`) y aplicación con `npm run db:migrate` (32 comandos).
    - Los envíos y su contenido, incluido el envío real de D2.4, son idénticos byte a byte.
    - La huella de los datos comerciales y de email no cambió.
    - Integridad ok, 0 claves foráneas rotas, 15 disparadores y ninguna tabla temporal.
  - **Partes nuevas, sin Worker:** `admin-access` 10 de 10 y `orders` 13 de 13.
  - **Partes sin Worker afectadas:** `email`, `email-queue`, `recovery`, `payments`, `reconcile` y `access`, todas completas.
  - **`npm run test:all`:** las primeras 15 partes, completas.
    - `harness`, `security` (69 de 69), `browser` (24 de 24, 0 conexiones externas de Chrome), las seis partes de productos con Worker, `product-media`, `product-files-unit`, `store`, `cart` y `checkout`.
    - `products` se ajustó antes: su prueba del inicio esperaba "Pedidos: próximamente", que E2 reemplazó.
    - **`checkout-return` falló 1 de 3** por un `fetch failed` con `ECONNRESET`, el síntoma intermitente ya documentado. No se reintentó, y E no cambió el código que recorre esa prueba. El corredor no sigue después de una falla.
  - **Partes con Worker que la batería no alcanzó,** corridas una vez cada una: `cron` 3 de 3, `email-worker` 3 de 3, `notify` 3 de 3 y `downloads` 10 de 10. **`recovery-worker` falló 1 de 2** por el mismo `fetch failed` con `ECONNRESET`, sin reintento.
  - **Roturas:** las 20 de E, 20 de 20 detectadas (sección 12). Además se verificaron las 3 cuyo texto cambió: "Sin chequeo de usuario" (`security`) y "Descarga sin exigir un pago vigente" y "Descarga sin exigir el pago" (`access`).
  - **Anomalía corregida:** esas dos roturas de `access` no aplicaban desde el commit de la etapa D. Al exportar `ENTITLED` en `downloads.ts` se había perdido un espacio. Se restituyó; ahora las 213 roturas registradas aplican.
- **27 de noviembre, última corrida autorizada de `npm run test:all` con el código de E,** sin modificar ningún archivo, sin cambios de configuración y sin reintentos:
  - **9 partes completas:** `harness` 39 de 39, `security` 69 de 69, `browser` 24 de 24 (0 conexiones externas de Chrome), `products` 22 de 22, `product-forms` 28 de 28, `product-status` 16 de 16, `product-rules` 17 de 17, `product-covers` 16 de 16 y `product-media` 9 de 9.
  - **`product-files`: FALLA DE ARRANQUE**, 0 de 11, con las 11 pruebas cortadas. Error exacto: `Falló la etapa "iniciar Worker": El Worker terminó antes de arrancar, código 3221226505 (0xC0000409)`. El visor de eventos de Windows no registró ningún evento de error, y no hubo intentos de conexión externa. Registros en `.test-logs\corridas\todas-2026-11-27T12-39-24-291Z\product-files\`.
  - **18 partes sin ejecutar,** porque el corredor no sigue después de una falla: `product-files-unit`, `store`, `cart`, `checkout`, `checkout-return`, `payments`, `reconcile`, `notify`, `cron`, `access`, `downloads`, `email`, `email-queue`, `email-worker`, `recovery`, `recovery-worker`, `admin-access` y `orders`.
  - **`product-files` había pasado 11 de 11 con el mismo código** en la corrida completa anterior (26 de noviembre).
  - **`test:all` sigue sin una corrida limpia.** En las corridas con el código de E, las fallas fueron de infraestructura o de arranque (`ECONNRESET` en `checkout-return` y `recovery-worker`, y esta FALLA DE ARRANQUE), no de aserciones funcionales.
  - **La falla de arranque no se considera resuelta.** No se reintentó ni se investigó.
- **27 de noviembre, etapa F: efecto lateral en la base local de trabajo** durante el primer pago `APRO`.
  - **Causa:** mientras corría la tienda de F (`127.0.0.1:4321`, base `.test-state-f-limpia`, expuesta por el túnel), también corría un `astro dev` aparte sobre la base de trabajo, escuchando en `[::1]:4321`. Chrome resolvió `localhost:4321` hacia esa segunda tienda, y el checkout se hizo ahí.
  - **Qué quedó:**
    - **En la base de trabajo:** el pedido `29c947d5…`, `pending`, creado a las 14:35:59 UTC con su preferencia (1 ítem, `recetas-proteicas`). Esa tienda no tenía `PUBLIC_SITE_URL`, así que la preferencia no llevaba retorno ni `notification_url` públicos.
    - **En Mercado Pago (sandbox):** el pago `191939857216`, `approved`, 12.990 ARS, a las 14:36:35 UTC, con ese pedido como `external_reference`.
    - **Sin registro local del pago:** no hubo retorno ni aviso, y nunca se ejecutó el Cron sobre la base de trabajo.
  - **Decisiones de Joaquín:**
    - la base de trabajo **no se restaura**;
    - el pedido y el pago **no se modifican ni se reembolsan**; su tratamiento posterior queda pendiente de su decisión;
    - el respaldo previo a F (`respaldo-f-20261127-130523`) sigue intacto.
  - **Corrección:** con su autorización se detuvo solo ese `astro dev` (PID 35092 y sus hijos: `workerd` y `conhost`). Después se verificó:
    - `[::1]:4321` quedó libre, y en el puerto 4321 escucha solo la tienda de F;
    - la tienda de F, el panel y el túnel siguen funcionando: `GET /` por el túnel respondió 200.
  - **Para el resto de F:** que no corra ninguna otra instancia de la tienda, y que las compras se hagan solo por la dirección del túnel.
  - **En la base de F,** el pedido `3cdd03aa…` quedó `pending` y sin pago.
- **27 de noviembre, etapa F: sesión en el sandbox con el túnel.** Tienda compilada sobre `.test-state-f-limpia`, panel solo local y credenciales de prueba de la aplicación JFitness Store (Joaquín confirmó en Mercado Pago Developers que el token es de esa aplicación y que el User ID de la vendedora coincide con `MP_COLLECTOR_ID`). **F quedó detenida en este punto**, por decisión de Joaquín.
  - **Compra `APRO`: validada de punta a punta.** El pedido `89c19ac0…` (1 ítem, 12.990 ARS) tiene el pago `190836359479`:
    - `approved`/`accredited`, válido y sin revisión;
    - importe y moneda iguales al pedido, y `external_reference` igual al pedido;
    - el pedido quedó `paid` (15:01:25 UTC).
  - **Retorno:** `/compra/exito` respondió 200 y quedó registrado el retorno.
  - **Aviso firmado: recibido y validado.**
    - Un aviso `type=payment` del pago respondió 200. La firma se valida antes que todo lo demás, así que un 200 implica una firma correcta.
    - Quedó registrado: el aviso procesado, sin reintentos ni error, y un evento de pago con origen `aviso`.
    - En el mismo minuto llegaron 6 avisos IPN sin firma (`topic=payment` ×2 y `topic=merchant_order` ×4), rechazados con 401, como prevé la etapa B.
    - No se puede saber si el aviso firmado llegó por la `notification_url` de la preferencia o por la URL del panel de la aplicación, porque las dos apuntan a la misma dirección.
  - **Email de acceso: funciona.**
    - `acceso`, `enviado` en el primer intento, sin errores, con el ID de Resend y el contenido sellado.
    - Corresponde al pedido `89c19ac0…` con la versión de acceso vigente (1).
    - Joaquín lo recibió con el enlace.
  - **Descarga: funciona.**
    - 1 descarga del PDF registrada (15:01:35 UTC) desde el retorno.
    - El canje del enlace del email (`POST /api/acceso`, 204) quedó registrado.
  - **Reembolso: no ejecutado.**
    - **Qué pasó:** el script (`POST /v1/payments/190836359479/refunds`, total, con una clave de idempotencia fija) exigía antes `live_mode: false` en el pago. Mercado Pago devolvió `live_mode: true`; los demás controles coincidieron (`approved`, cobrador, referencia, 12.990 ARS y 0 devuelto).
    - **El control previo detuvo la operación antes del POST correctamente:** no hubo reembolso ni modificaciones, ni en Mercado Pago ni en la base.
    - **Motivo para no seguir:** no se encontró documentación oficial de Mercado Pago que confirme que un pago de prueba puede informar `live_mode: true`.
      - La referencia de "Obtener pago" leída no lo describe, y la guía de Webhooks solo lo muestra en un ejemplo.
      - Hay reportes de terceros en ese sentido, pero no son oficiales.
    - **Decisión de Joaquín:** no se flexibiliza el control sin confirmación oficial, y el reembolso queda pendiente.
    - **Estado actual:** el pago sigue `approved`, el pedido `paid` y el acceso vigente.
  - **Sin cambios de código, credenciales ni datos** durante la sesión. No se ejecutó el Cron.
- **27 de noviembre, etapa G, momento 1: dominio de envío y ajustes de la zona.**
  - **Estado previo:** la zona `jotafitness.com.ar` estaba Active en Cloudflare (plan Free), delegada en `javier.ns.cloudflare.com` y `luciana.ns.cloudflare.com`, sin aplicaciones de Workers y con cero registros en el escaneo inicial. Joaquín confirmó que el dominio nunca estuvo conectado a Tiendanube ni a otro servicio, y que no tiene correo, así que no había registros que preservar.
  - **Lo hizo Joaquín, a mano:**
    - en Resend, el dominio `mail.jotafitness.com.ar` en la región `sa-east-1`, con el seguimiento de clics y de aperturas desactivado; quedó **Verified**, con Forge en estado **Ready**;
    - en Cloudflare, los tres registros que generó Resend, y en la zona, "Always Use HTTPS" activado, TLS mínimo 1.2 y el certificado universal comprobado.
  - **Registros (esquema actual de Resend Forge):**

    | Nombre | Tipo | Destino o contenido |
    |---|---|---|
    | `rsend.mail.jotafitness.com.ar` | CNAME | `rsend-sae1.forge.rmta.net` (TTL 300) |
    | `send.mail.jotafitness.com.ar` | CNAME | `send.forge.rmta.net` (TTL 300) |
    | `resend._domainkey.mail.jotafitness.com.ar` | TXT | Clave DKIM generada por Resend (un registro, empieza con `p=`, 218 caracteres; el valor no se copia acá) |

    - Todos son solo DNS, sin proxy.
    - El esquema anterior de Resend (un MX y un TXT de SPF en `send.<dominio>`) ya no es el que genera: ahora son dos CNAME hacia su plataforma Forge, y el DKIM sigue como TXT.
  - **Verificación DNS de solo lectura (Claude):** se consultaron el DNS público (1.1.1.1) y un servidor de nombres de la zona; los dos respondieron igual.
    - **`rsend.mail`:** detrás del CNAME responden un MX `feedback-smtp.sa-east-1.amazonses.com` (prioridad 10) y un SPF `v=spf1 include:amazonses.com ~all`. Coinciden con la región.
    - **`send.mail`:** detrás del CNAME responden un MX `feedback.forge.rmta.net` (prioridad 10) y un SPF de Resend.
    - **DKIM:** publicado; no se mostró su valor.
    - **Sin conflictos:** en los nombres con CNAME no hay otros registros, y en `resend._domainkey.mail` solo está el TXT.
    - **Nombres sin registros, como se esperaba:** `mail.jotafitness.com.ar` y la raíz no tienen ninguno; `www`, `admin` y `_dmarc` no existen.
  - **Decisiones de Joaquín sobre la raíz y el DMARC:** no se cargan, por ahora, el SPF `v=spf1 -all` ni el MX nulo de la raíz, ni el registro `_dmarc` (`p=none`, sin `rua`).
    - **Por qué:** no son necesarios para los envíos y se prefiere no agregar configuraciones sin una necesidad concreta.
    - **Cuándo:** se pueden agregar en cualquier momento, sin depender de nada más.
  - **Sin pruebas de envío,** sin cambios de código, sin despliegues y sin commits. El momento 1 queda **cerrado**.
- **28 de noviembre, etapa G: migración del almacenamiento de R2 a Workers KV.**
  - **Por qué:** se decidió empezar con Cloudflare Free y sin medio de pago, y R2 exige activar una suscripción (sección 6, "Almacenamiento de PDF y portadas").
  - **Cambio:** 15 archivos de código, configuración y pruebas. Los bindings `FILES` y `MEDIA` pasan de R2 a KV en los dos Workers.
  - **Pruebas específicas del almacenamiento: 80 de 80.**
    - Sin Worker: `files`, `media` y `access`, 35 de 35.
    - Con Worker: `product-files` (incluye un PDF de 20 MB), `product-covers`, `store` y `downloads`, 45 de 45.
    - En la primera corrida, el escenario "Devuelto, sin pago vigente, ítem bloqueado o acceso revocado" no llegó a ejecutarse: `wrangler d1 execute` local devolvió un `internal error` en la preparación, una falla de infraestructura. Se reintentó una sola vez, con autorización, y pasó.
  - **No se corrieron:** `test:all`, la suite de mutaciones (las 3 roturas afectadas se adaptaron y se verificó que su texto aparece una sola vez en el código) ni las partes `cart` y `checkout`.
  - **Sin** namespaces remotos, recursos de Cloudflare, credenciales, despliegues ni commits.
- **29 de noviembre (hora de Argentina), etapa G: recursos de Cloudflare creados (KV y D1).**
  - **Sesión de Wrangler:** la inició Joaquín con `wrangler login` desde su PowerShell, porque los tres intentos desde el entorno de Claude vencieron sin recibir la autorización. La cuenta autenticada es una sola.
  - **Workers KV:** se crearon solo `FILES` (`2e54cdbda7584fc9b3d107b2797e1119`) y `MEDIA` (`22deffdd6762457ab1e3a5799f7f3693`). Antes no había ninguno. Los `id` reales reemplazaron a los marcadores en `wrangler.jsonc` y `admin/wrangler.jsonc`. Los dos están vacíos.
  - **D1:** se creó solo la base `jfitness`, con el ID `0994d705-a8fe-4062-a638-5b0438828259`, en la región **ENAM** (este de América del Norte). Antes no había ninguna base. Antes de migrar estaba vacía: solo tenía la tabla interna `_cf_KV`. El `database_id` real reemplazó al marcador en las dos configuraciones.
  - **Migraciones `0001` a `0009` aplicadas con `--remote`, sin errores.**
  - **Comprobaciones posteriores, de solo lectura, todas correctas:**
    - ninguna migración pendiente, y las 9 en `d1_migrations`;
    - las 18 tablas del esquema, sin tablas temporales (`orders_copia`, `email_log_nuevo` ni `email_log_orders_nuevo`);
    - 29 índices y 24 disparadores;
    - la clave foránea de `email_log_orders` apunta a `email_log`;
    - `PRAGMA foreign_key_check` vacío;
    - una fila en `email_settings`, con la fecha de corte `2026-11-30 02:30:58` UTC (fija);
    - las columnas esperadas de `orders` y `product_files`.
  - **La versión de SQLite no se puede consultar:** D1 no admite `sqlite_version()`. En su lugar, `EXPLAIN` compiló sin ejecutar `UPDATE … RETURNING` y `UPDATE … FROM`, sin escribir datos.
  - **Decisión sobre la región: se conserva ENAM.** D1 no ofrece Sudamérica ([ubicación de datos de D1](https://developers.cloudflare.com/d1/configuration/data-location/): *"not currently supported for South America"*), y de las regiones disponibles ENAM es la más cercana a Argentina. Una base no se puede mover de región sin recrearla, y recrearla no daría ninguna mejora.
  - **Latencia desde Argentina:** cada consulta a D1 viaja hasta ENAM. **No está medida:** se mide en la producción privada.
  - **Estado:** D1 y KV creados, **sin despliegue, sin medio de pago y sin servicios pagos**. Cloudflare no pidió pago ni suscripción. No se configuraron secretos, Access ni WAF, y no se hicieron commits.

**Pendientes:**

| Qué | Cuándo | Quién |
|---|---|---|
| Reserva atómica con `UPDATE … RETURNING` en **D1 remoto**: en local funciona con Wrangler (prueba `cron`). En la base remota la sentencia compila (`EXPLAIN`, 29 de noviembre); falta verla ejecutarse con el Cron real | Etapa G, en la producción privada | Claude |
| `npm run test:all` limpio después de las migraciones `0007` y `0008`: las dos corridas completas fallaron por el `internal error` intermitente de Wrangler (`cart` y `checkout`), y esas partes pasaron solas | Antes de publicar | Claude, con autorización |
| Listas de esperados de las 15 roturas de la etapa D (`--record`) | **Hecho** el 24 de noviembre de 2026: registradas y verificadas, 15 de 15 detectadas (sección 12) | Claude, con autorización |
| Forma del cuerpo de error de Resend con un error real | Etapa G, o la primera vez que ocurra | Claude |
| Verificación real de Cloudflare Access: organización, código de un solo uso, aplicación de `admin.jotafitness.com.ar`, política de un solo email, AUD y que el panel valide el token real | Etapa G | Joaquín configura Access; Claude verifica |
| Cupo de usuarios y medio de pago del plan gratuito de Zero Trust: las páginas oficiales consultadas el 26 de noviembre confirman que existe, pero no dicen el cupo ni si pide medio de pago | Antes de activar Access (G) | Joaquín, en el panel de Cloudflare |
| Fallas intermitentes de infraestructura: `ECONNRESET` en las partes con la tienda compilada (`checkout-return` y `recovery-worker`, 26 de noviembre) y FALLA DE ARRANQUE 0xC0000409 en `product-files` (27 de noviembre, sin resolver). `test:all` sigue sin una corrida limpia | Antes de publicar | Claude, con autorización |
| CPU real del Cron (solo con el plan gratuito) | Etapa B2. El plan gratuito se decidió el 28 de noviembre de 2026, así que la medición es obligatoria antes de publicar | Claude, con `wrangler login` y autorización para los recursos temporales || Clave de idempotencia y seguimiento de clics desactivable en el proveedor de email | Etapa D | Claude, al presentar las opciones |
| Modo binario con la tarjeta `CONT`, con y sin él | Etapa F | Joaquín paga en el sandbox; decide después si se adopta |
| Si los avisos de `notification_url` llegan firmados: **en parte** el 27 de noviembre. Llegó un aviso firmado y válido, pero no se puede distinguir si vino por la `notification_url` o por la URL del panel, porque apuntan a la misma dirección | Etapa F | Automático durante la prueba |
| Si Chrome guarda en su historial la URL original con el fragmento | Etapa F | Claude |
| Que un cliente no pueda falsificar `CF-Connecting-IP`: por el túnel, una petición con un valor falso tiene que guardar el HMAC de la IP real | Etapa F | Claude |
| Un reembolso real en el sandbox (por la API): **no ejecutado.** El 27 de noviembre el control previo lo detuvo, porque el pago `190836359479` informa `live_mode: true`. No se flexibiliza el control sin confirmación oficial | Etapa F | Claude, con autorización |
| Significado de `live_mode` en los pagos de prueba: no hay documentación oficial que confirme que un pago de cuentas y credenciales de prueba informe `live_mode: true`. **No resuelto** | Antes de retomar el reembolso | Joaquín decide (por ejemplo, una consulta al soporte de Mercado Pago) |
| Pago sandbox `191939857216` del pedido `29c947d5…` de la base de trabajo (efecto lateral): sin tocar ni reembolsar | Cuando Joaquín decida | Joaquín |
| Pago con cupón o descuento de Mercado Pago y pago en cuotas con interés: que `transaction_amount` siga igual al total del pedido (**no validado en una prueba real**) | Etapa F, si el sandbox lo permite; si no, en la compra real de la etapa G | Joaquín paga; Claude verifica en solo lectura |
| CPU de las páginas de la tienda; Cron Triggers que ya existan en la cuenta | Etapa G | Claude, con la sesión de Wrangler iniciada |
| `MP_COLLECTOR_ID` de producción corresponde al token de producción (`scripts/verify-mp-account.mjs`). **Obligatoria antes de publicar** | Etapa G | Joaquín ejecuta el script con las credenciales de producción; solo informa si coinciden |
| Workers KV en Cloudflare: crear los namespaces de `FILES` y `MEDIA` y reemplazar los `id` marcadores | **Hecho** el 29 de noviembre de 2026 (sección 11) | Claude, con autorización |
| Latencia de las consultas a D1 (región ENAM) desde Argentina | Etapa G, en la producción privada | Claude |
| Workers KV en el entorno privado: demora real de propagación, subida de un PDF de 20 MB a KV real y si el runtime junta el archivo en memoria dentro de `put` | Etapa G, en la producción privada | Claude |
| Política de limpieza de versiones anteriores de PDF en KV (límite de 1 GB): **no definida** | Cuando el almacenamiento lo requiera | Joaquín decide |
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

### Pruebas de las etapas D2.1 y D2.2

- **Partes nuevas:**
  - `email`: 20 pruebas, sin Worker.
    - **Qué cubren:** configuración, creación y cierre del envío, fecha de corte, clasificación de cada respuesta de Resend y calendario de reintentos (13 intentos y `agotado`).
    - **Escenarios de envío:**
      - envío válido;
      - sin configuración;
      - dos intentos a la vez;
      - reserva vencida y proceso viejo;
      - error temporal;
      - cuota, clave y configuración;
      - contenido rechazado;
      - sin respuesta;
      - 200 sin `id` válido;
      - respuesta perdida sin entrega doble;
      - cancelación por revocación o por pérdida del derecho.
    - **Recuperación y datos:** recuperación con varios enlaces y que la base no guarde datos sensibles.
  - `email-queue`: 8 pruebas, sin Worker (la octava, de D2.3: cierre de recuperaciones pendientes abandonadas).
    - **Al confirmar un pago:** `sendAccessEmail` y el aviso a quien escucha en `processEntry`.
    - **Fase de emails del Cron:** creación de los envíos que faltan, presupuesto compartido (nunca más de lo que deja la reconciliación ni de 47), hora límite, pausa, reintentos, reserva vencida y recuperación trabada.
  - `email-worker`: 3 pruebas, sobre la tienda compilada:
    - el retorno aprobado responde sin esperar el email, que llega una vez con un enlace válido;
    - con Resend sin responder, la página responde igual y el envío queda incierto;
    - el aviso firmado.
- **Ajuste en una parte existente:** `cron` suma una prueba: después de reconciliar, la misma corrida crea y manda el email de los pedidos pagados desde la fecha de corte, y nunca el de uno anterior.
- **Roturas de D2.1 y D2.2:** registradas en `test:mutations` al cerrar la etapa D (ver "Roturas de la etapa D").

### Pruebas de la etapa D2.3

- **`recovery`:** 10 pruebas, sin Worker.
  - **Límites:** por email (3 por hora y 5 cada 24 horas), por IP (10 por hora), total (60 por hora), 25 solicitudes a la vez y borrado a las 48 horas.
  - **Hashes:** con etiqueta propia, sin el email ni la IP en claro.
  - **Contenido:** solo pedidos con derecho, del más reciente al más antiguo, 20 como máximo, con su versión actual; sin pedidos no se crea nada.
  - **Cupos:** 5 por hora, 20 por día y el umbral de 80, que no bloquea los emails de acceso.
  - **Solicitud completa:** un solo mensaje, solo a esa dirección, con enlaces válidos; los casos sin envío (sin compras, formato inválido, sin IP, sin configuración, fuera del límite o con error de la base); y sin reintentos, tampoco desde el Cron.
- **`recovery-worker`:** 2 pruebas, sobre la tienda compilada.
  - El formulario es privado, otro sitio no puede enviarlo y un email inválido se informa.
  - Respuesta idéntica exista o no el email: solo el que tiene compras recibe el mensaje, y su enlace se canjea por la cookie y muestra la descarga.
- **Roturas de D2.3:** registradas en `test:mutations` al cerrar la etapa D.

### Roturas de la etapa D

15 roturas en [scripts/product-mutations.mjs](../scripts/product-mutations.mjs), todas sin Worker. Cada una se verificó el 23 o el 24 de noviembre con un script temporal que la aplicaba, corría la parte y restauraba el archivo (verificado por hash), y todas se detectaron.
- **`npm run test:mutations -- --suite=email`** (6): cierre sin control de la reserva, sin revalidar la versión, sin fecha de corte, sin clave de idempotencia, reserva sin esperar el vencimiento y sin revalidar el derecho a descargar.
- **`--suite=recovery`** (6): sin límite por email, sin límite por IP, enlaces del más antiguo al más reciente, pedidos sin derecho, sin tope de 20 y sin el umbral de 80.
- **`--suite=email-queue`** (3): cierre de abandonadas sin plazo, sin exigir `pendiente` y sin cierre.

**Registradas y verificadas el 24 de noviembre** en `test:mutations`:
- **Registro:** primera corrida con `--record` de las tres suites, con las 15 registradas. Antes de copiarlas se revisó cada lista: cada rotura hace fallar justo las pruebas de la protección que quita. Las listas se agregaron a `scripts/mutations-expected.json` sin cambiar las entradas de otras etapas (de 178 a 193).
- **Verificación sin `--record`:** **15 de 15 detectadas** (`email` 6, `recovery` 6 y `email-queue` 3), con los archivos originales sin cambios.
- **Envío sin clave de idempotencia** hace fallar 4 pruebas: la del 200 sin `id`, agregada después de la verificación original, también comprueba la clave.
- **Texto adaptado:** "Reserva sin esperar el vencimiento" se verificó con el texto anterior a D2.2 (`?4` en `claimSend`). La misma condición pasó a `CLAIMABLE` con `?1`, y la rotura registrada usa el texto actual.
- **Comprobación estática:** sin correr pruebas, se verificó que cada texto que reemplaza una rotura aparece exactamente una vez en el código actual.

### Pruebas y roturas de la etapa E

- **`admin-access`:** 10 pruebas, sin Worker, con claves RSA y tokens generados en cada corrida y las claves públicas simuladas en `127.0.0.1`.
  - **Configuración:** completa o incompleta.
  - **Token:** válido, cada motivo de rechazo y cómo se guardan las claves (rotación, kid desconocido y claves caídas).
  - **El panel entero en modo Access:**
    - 403 sin un token válido;
    - sesión creada a partir del email de Access;
    - sin formulario de contraseña;
    - la sesión de un email no sirve para otro;
    - CSRF y origen en las escrituras;
    - salida por Access.
  - **Modo local:** el mismo de antes.
- **`orders`:** 13 pruebas, sin Worker, con el panel entero sobre SQLite en memoria y Mercado Pago y Resend simulados.
  - **E2:** lecturas y escapado.
  - **E3:** reenvío, reenvío sin derecho o sin configuración, revocación, bloqueo, CSRF y el Cron con reenvíos.
  - **E4:** restitución hecha, cancelada porque ya no hay contracargo, y los casos que no aplican.
  - **Migración `0009`:** sobre una base con datos.
- **Ajuste en una parte existente:** `products` ("Da acceso a productos y al panel de pedidos, revisión, avisos y emails").
- **Roturas:** 20, registradas con `--record` y verificadas el 26 de noviembre: 20 de 20 detectadas.
  - **`npm run test:mutations -- --suite=admin-access`** (10): sin firma, otro algoritmo, sin emisor, sin audiencia, sin vencimiento, sin `nbf`, sin tipo, sin lista de emails, sin dirección y un token rechazado aceptado.
  - **`--suite=orders`** (10): revocar sin confirmación, revocación sin auditoría, bloqueo de un ítem de otro pedido, reenvío sin exigir derecho, restitución sin confirmación, sin cancelar si ya no hay contracargo y sin motivo mínimo, Cron que reintenta reenvíos, Cron sin cierre de reenvíos y reenvío fallido reabrible (`0009`).
  - **Sin rotura propia:** "restitución de un pago no válido". La protección está en dos capas (el panel y la sentencia de la base), y quitar una sola no cambia el resultado.

## 13. Etapas hasta publicar

| Etapa | Qué incluye | Depende de | Esfuerzo estimado |
|---|---|---|---|
| A. Confirmación | `0005`, función de confirmación, `payments` y eventos, estado del pedido (con `disputed` y contracargos), exclusión del efectivo, `notification_url`, retorno verificado, simulador ampliado | Aprobación | 2,5 a 3 días |
| B. Avisos y Cron | Aviso firmado, bandeja, Cron por unidades con reservas, presupuesto y hora límite, secuencia de preferencias y reverificación por estado; prueba local de carga; medición real de CPU si se usa el plan gratuito | A | 2 a 2,5 días |
| C. Entrega | Credencial HMAC, cookie `__Host-jf_compras`, canje del enlace, descarga inmediata, `/descargas`, R2, revocación, `/mis-compras` | A; `ACCESS_TOKEN_SECRET` en `.dev.vars` | 2 días |
| D. Email | Envío al pagar con clave de idempotencia, reintentos desde el Cron y el panel | A y C; proveedor elegido | 1 día |
| E. Panel mínimo | Pedidos, pagos en revisión, avisos fallidos, emails no enviados, reenviar acceso, revocar, bloquear ítems, restitución por contracargo y Cloudflare Access en el panel (**implementada en local el 26 de noviembre de 2026**; la verificación real de Access, en G) | A a D | 1 a 1,5 días |
| F. Prueba integral en sandbox | Túnel; `APRO`, `OTHE`, `CONT` con y sin modo binario, un aviso real, un reembolso, historial del navegador | A a E; clave de avisos de prueba; sesión de Joaquín | 1 día |
| G. Publicación | Dominio, D1 y KV remotos (KV reemplaza a R2 desde el 28 de noviembre de 2026), secretos, Cron, Access en el panel, verificación de `MP_COLLECTOR_ID` contra el token de producción (obligatoria), textos legales, CPU de la tienda, compra real de bajo monto | F; proveedor y DNS del email; `wrangler login`; costos aprobados; credenciales de producción | 1 a 2 días |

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
| La tienda usa la API de **Preferences** (Checkout Pro). Mercado Pago promueve la API de **Orders** para integraciones nuevas, y Orders ya sirve para Checkout Pro, pero con otro modelo: `checkout_url`, sin `notification_url` por pedido, avisos con tópico `order` y `X-Idempotency-Key` obligatoria. Si Preferences se declarara obsoleta, la migración tocaría el checkout, los avisos, la confirmación y la reconciliación | Decisión de la etapa F: **se mantiene Preferences y no se migra.** Al revisarlo no figuraba como obsoleta en la documentación oficial, y es la API que verificaron las etapas A a F. Antes de publicar (etapa G) se vuelve a revisar el registro de cambios de Mercado Pago; un aviso de obsolescencia se trata como una etapa propia, con su plan y aprobación |
| Consistencia eventual de Workers KV: justo después de subir un PDF o una portada, puede no verse durante 60 segundos o más en otras ubicaciones | La descarga responde "no disponible" sin entregar ni contar nada, y nunca entrega otra versión. Esperar unos minutos antes de publicar (sección 6) |
| Almacenamiento de KV limitado a 1 GB en el plan gratuito, con las versiones anteriores conservadas y sin limpieza automática | Al alcanzar el límite gratuito, la subida puede fallar con error. Hoy no hay medios de pago ni servicios pagos activados (sección 6); esa condición se vuelve a revisar si cambia la configuración de facturación. Se revisa el espacio; la limpieza se decide aparte |
| Hallazgo menor (etapa B1): volver a consultar un pago **sin cambios** actualiza su `updated_at`, así que esa columna indica la última consulta y no el último cambio | Se acepta por ahora y **no se modifica la implementación**. El historial real de cambios está en `payment_events`, y el estado, el acceso y la agenda no se ven afectados |

## 16. Acciones manuales de Joaquín

| Cuándo | Acción | Obligatoria |
|---|---|---|
| Antes de probar la etapa A a mano | Agregar `MP_COLLECTOR_ID=<número de la cuenta de prueba>` a `.dev.vars` (el número figura en el panel de Mercado Pago, en los datos de la aplicación de prueba) y ejecutar `node scripts/verify-mp-account.mjs` | Sí: sin esa variable la tienda local no inicia pagos |
| Antes de la prueba local del Cron (etapa B1, tarea 9) | Agregar `MP_ACCESS_TOKEN` y `MP_COLLECTOR_ID` de la cuenta vendedora de prueba a `admin/.dev.vars`. Son los mismos valores que en `.dev.vars` de la tienda. Claude no abre ese archivo; se verificó solo con `scripts/verify-mp-account.mjs`, con autorización puntual | **Hecho el 18 de noviembre de 2026** (coinciden; cuenta de prueba `test_user`, MLA) |
| Antes de B2, solo con el plan gratuito | Decidir el plan de Cloudflare (**decidido el 28 de noviembre de 2026: Workers Free**; `wrangler login` hecho el 29 de noviembre); si es el gratuito, `wrangler login` en el navegador y autorizar el Worker y la D1 temporales de la medición de CPU (se confirma el procedimiento antes de pedirlo) | Sí para medir con el plan gratuito; no con el plan pago |
| Antes de probar la etapa C a mano | Agregar `ACCESS_TOKEN_SECRET` (al menos 32 bytes al azar, por ejemplo con `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`) a `.dev.vars`. Lo hace Joaquín; Claude no lo genera ni lo lee. Las pruebas automáticas usan un secreto sintético propio | **Hecho el 21 de noviembre de 2026**, en `.dev.vars` de la tienda; se comprobó por su efecto, sin leer el archivo (sección 11) |
| Antes de D | Elegir proveedor de email y aprobar su costo (Claude presenta opciones con precios) | **Hecho el 22 de noviembre de 2026:** Resend, plan gratuito (sección 7) |
| Antes de la prueba manual de D2 (D2.4) | Crear la cuenta de Resend y cargar, en `.dev.vars` y en `admin/.dev.vars` (el Cron del panel reintenta los emails): `RESEND_API_KEY`, `EMAIL_FROM` (el remitente de prueba de Resend) y `STORE_URL` (`http://` solo con `localhost`). En `admin/.dev.vars` también `ACCESS_TOKEN_SECRET`, con el **mismo valor** que el de la tienda. Lo hace Joaquín; Claude no lee esos archivos y comprueba la disponibilidad sin mostrar valores | Hecho el 24 de noviembre de 2026 (verificado sin mostrar valores; usado en D2.4) |
| Antes de F | Crear la clave secreta de avisos en la aplicación de prueba de Mercado Pago y cargarla en `.dev.vars` (`MP_WEBHOOK_SECRET`) | Sí |
| En F | Una sesión de unos 45 minutos: iniciar sesión con la cuenta compradora de prueba y pagar en las pestañas que abre Claude | Sí (la parte del modo binario es opcional) |
| En F | Autorizar un reembolso de prueba por la API del sandbox | Opcional, recomendado |
| Antes de G | Cargar los registros DNS del proveedor de email | **Hecho el 27 de noviembre de 2026** (momento 1 de G): `mail.jotafitness.com.ar` verificado en Resend, región `sa-east-1` (sección 11) |
| En G | Elegir el dominio o subdominio de la tienda | Sí |
| En G, antes de activar Access | Confirmar en el panel de Cloudflare el cupo de usuarios y si el plan gratuito de Zero Trust pide un medio de pago (las páginas oficiales consultadas el 26/11 no lo dicen); no contratar ni agregar medios de pago sin decidirlo | Sí |
| En G | Crear la organización de Zero Trust, agregar el proveedor "One-time PIN", crear la aplicación propia para `admin.jotafitness.com.ar` con una política que permita solo su email, y pasar a Claude el dominio del equipo y el AUD de la aplicación (no son secretos) | Sí |
| En G | `wrangler login` (**hecho el 29 de noviembre de 2026**, desde la PowerShell de Joaquín); aprobar costos si Cloudflare pide un medio de pago (Access) o el plan pago. R2 ya no hace falta: desde el 28 de noviembre de 2026 el almacenamiento es Workers KV, sin suscripción (sección 6) | Sí |
| En G, momento 4 | Crear las credenciales de la operación local del panel con `npm run admin:setup -- --operacion` (escribe solo `admin/.dev.vars.operacion`) e iniciarlo con `npm run admin:operacion`. No iniciar sesión hasta aprobarlo: escribe en la D1 de producción (sección 6) | Sí |
| En G | Cargar las credenciales de producción de Mercado Pago, su clave de avisos y `ACCESS_TOKEN_SECRET` con `wrangler secret put`, y `MP_COLLECTOR_ID` de producción | Sí |
| En G, antes de publicar | Ejecutar `node scripts/verify-mp-account.mjs` con el token y el `MP_COLLECTOR_ID` de producción (como variables de entorno o con `--vars-file=ruta`); tiene que decir "coinciden" | Sí |
| En G | Revisar y aprobar los textos legales (Claude redacta el borrador) | Sí |
| En G | Una compra real de bajo monto y, si querés, su reembolso | Sí la compra; opcional el reembolso |
| Sin fecha | Consultar al soporte de Mercado Pago quién recibe el dinero en `charged_back` con `settled` y `reimbursed` | Opcional |
| Cuando quieras | Capturas de Ipanema para el ajuste visual | Opcional |

Todo lo demás lo hace Claude: código, migración, pruebas, túnel, consultas de solo lectura al sandbox, borradores legales y, con autorización en cada paso, los recursos de Cloudflare y el despliegue.
