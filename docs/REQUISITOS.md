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

## Decisiones del panel y la tienda

8. **Prioridad del panel:** primero productos y pedidos. Asesorías, contenido, clientes y métricas quedan para una etapa posterior.
9. **Seguridad:** el panel tiene autenticación desde el diseño inicial. No hay rutas administrativas públicas ni accesibles sin autorización.
10. **Compra sin cuenta:** el enlace de descarga se entrega automáticamente cuando Mercado Pago confirma el pago, con un mecanismo para recuperarlo y volver a descargar.
11. **PDF:** los compradores anteriores reciben siempre la última versión disponible.
12. **Categorías iniciales:** Recetarios y Guías.
13. **Servicios:** todo se mantiene en local mientras sea posible. Antes de activar un servicio, cargar una tarjeta o generar un costo, se consulta con el importe o requisito concreto.
