# Procedimiento manual de arrepentimiento

Uso interno. Describe lo que hay que hacer a mano: el sistema solo registra las solicitudes del
formulario, muestra el código e intenta mandarlo por email. No avisa, no aprueba, no rechaza, no
revoca ni reintegra nada por su cuenta. La vista del panel (`/withdrawals`, "Arrepentimientos") es
de solo lectura.

Plazos comprometidos en la política publicada (`/arrepentimiento`):

- **24 horas** para que la persona tenga su código de solicitud por el mismo medio por el que pidió.
- **5 días hábiles** desde que la solicitud está completa (se puede identificar la compra) para
  resolverla e iniciar el reintegro que corresponda.

## 1. Revisión diaria (todos los días, también si no esperás solicitudes)

1. Abrir el panel → **Arrepentimientos**.
2. En cada solicitud nueva, mirar la columna **Email con el código**:
   - **Enviado**: la persona ya tiene el código. Seguir con el paso 3.
   - **Pendiente**, si pasaron más de unos minutos desde que se recibió, o **Falló**, **No enviado
     por límite** o **No enviado (email sin configurar)**: escribirle desde
     `contacto@jotafitness.com.ar` a la dirección de la solicitud **dentro de las 24 horas** desde
     que se recibió. El email lleva el código, la fecha y hora de recepción y el texto de la sección 4.
3. Seguir con la resolución (sección 3).

## 2. Solicitudes que llegan por email o WhatsApp

1. **Dentro de las 24 horas**, registrar la solicitud con el mismo formulario público:
   abrir `/arrepentimiento` y completar el email de la compra que indicó la persona (si no lo dio,
   el email desde el que escribió) y el número de operación si lo dio.
   - La constancia que se ve en pantalla muestra el **código**. Anotarlo.
   - El formulario además intenta mandar el código a ese email, con respuesta a
     `contacto@jotafitness.com.ar`.
   - El formulario admite 10 solicitudes por hora desde una misma conexión y 30 por hora en total.
2. Responder **por el mismo medio** (email o WhatsApp) con el código y la fecha y hora de recepción
   del mensaje original.
3. Si el formulario no funciona (error, límite o la tienda no está disponible): responder igual
   **dentro de las 24 horas** por el mismo medio, acusando recibo con la fecha y hora del mensaje
   original, y registrar la solicitud en cuanto el formulario vuelva a funcionar para mandarle el
   código. Guardar la conversación.

## 3. Resolución (dentro de los 5 días hábiles)

1. En **Arrepentimientos**, la columna **Pedidos con ese email** muestra los pedidos de esa
   dirección: estado, fecha de pago y descargas. Abrir el pedido para ver el detalle.
   - Si no aparece ninguno (por ejemplo, compró con otra dirección): pedirle a la persona, por el
     mismo medio, el email de la compra o el número de operación de Mercado Pago. La solicitud está
     completa cuando se puede identificar la compra.
   - Si aparecen varios: confirmar con la persona a qué compra se refiere (número de operación).
2. Verificar que esté dentro del plazo legal: 10 días corridos desde el día siguiente a la aprobación
   del pago o a que el producto quedó disponible, lo que ocurra último; si el último día no es hábil,
   se extiende al primer día hábil siguiente.
3. Decidir según la política publicada:
   - Dentro del plazo **y sin descargas**: se acepta.
   - Con descargas: **no se rechaza automáticamente por el contador**. El contador sube cuando la
     tienda empieza a entregar el archivo; no prueba que la descarga haya terminado. Revisar el caso
     y responder por escrito con la decisión y sus fundamentos.
4. Si se acepta: hacer el **reintegro total en Mercado Pago**, a mano, desde la operación de la
   compra. Cuando Mercado Pago informa el reintegro total, la tienda marca el pedido como Devuelto y
   desactiva el acceso sola; verificarlo en el detalle del pedido del panel.
5. Responder a la persona con la decisión. Si se aceptó, aclarar que la acreditación depende de
   Mercado Pago y de su medio de pago.

## 4. Texto base para mandar el código a mano

> Recibimos tu solicitud de arrepentimiento.
>
> Código de la solicitud: ARR-XXXX-XXXX
> Fecha y hora de recepción: DD/MM/AAAA HH:MM (hora argentina)
>
> Vamos a revisarla y te vamos a responder por este medio. Si corresponde un reintegro, lo vamos a
> resolver e iniciar dentro de los 5 días hábiles desde que recibimos la solicitud completa. La
> acreditación posterior depende de Mercado Pago y del medio de pago que usaste.

## 5. Registro

El sistema no guarda la decisión ni la fecha de resolución de cada solicitud. Conservar la
conversación (hilo de email o chat de WhatsApp) y el comprobante del reintegro de Mercado Pago.
