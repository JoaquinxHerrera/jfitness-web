# Requisitos que condicionan todas las etapas

1. **Fidelidad:** conservar el diseño de Ipanema. Cada página se aprueba visualmente. Las diferencias importantes se consultan antes de avanzar.
2. **Pago:** Checkout Pro con redirección a Mercado Pago, priorizando confirmación confiable.
3. **Panel:** productos, precios, descripciones, imágenes, PDF, pedidos, clientes, métricas, asesorías, WhatsApp y contenido se gestionan sin tocar código.
4. **Asesorías:** no se compran, no entran al carrito ni tienen checkout.
5. **Costos:** consultar costo y alternativa antes de contratar un servicio, agregar un medio de pago o superar un plan gratuito.
6. **Publicación:** no publicar sin autorización.
7. **Privacidad:** el número de WhatsApp no se guarda en código ni en referencias.

## Consecuencia para el diseño

Todo texto o dato editable desde el panel se define desde la Etapa 1 fuera de los componentes, con la forma que tendrá en la base de datos. Ningún componente tiene precios, descripciones, número ni mensajes escritos a mano.
