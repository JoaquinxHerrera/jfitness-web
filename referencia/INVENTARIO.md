# Inventario de referencia (Etapa 0)

Origen: Ipanema, commit `28ce2e8`.

## Capturas

| Carpeta | Contenido | Uso |
|---|---|---|
| `capturas/` | Home real del borrador, 24/10/2026, después del último commit. Anchos: 360, 390, 767, 768, 991, 992, 1199, 1200 y 1440 | Referencia principal |
| `capturas/previas-con-grilla/` | Home real anterior al ajuste final. Anchos: 390, 768, 1024 y 1440 | Solo tarjetas de producto y ancho 1024 |

Notas para interpretarlas:
- La barra blanca superior pertenece a la vista previa de Tiendanube y no es parte del diseño.
- El difuminado del pie es una máscara de privacidad. Logo y textos reales están en `contenido/`.
- La sección de recursos falta en `capturas/`: no había productos destacados en ese momento.
- La grilla previa usa productos de ejemplo de Tiendanube.

## Falta

Catálogo, página de producto y carrito de Ipanema no tienen captura real. La vista previa responde 410 desde este entorno y no se reemplazó por una simulación.

## Diseño

- `diseno/tokens.json`: colores, tipografías, radios, botones y variables.
- `diseno/ipanema-css-propio.css`: CSS propio, para adaptar.
- `medidas/`: alturas, márgenes, títulos, tarjetas y botones por ancho.

## Contenido

- `contenido/ipanema-contenido.json`: inicio, producto, categoría, encabezado y pie. El número aparece como `{{WHATSAPP_NUMERO}}`.
- `contenido/textos-morelia.md`: textos orientados a productos; varios siguen pendientes de aprobación.
- `contenido/preguntas-frecuentes.html`: preguntas con datos pendientes.

## Recursos

- `recursos/fotos/`: 10 imágenes.
- `recursos/logos/`: 12 PNG y 9 SVG.
- Fuentes Archivo e Inter: se instalan como paquetes en la Etapa 1.
- Los 28 originales siguen en `jotafitness-web/material/mis-fotos/`.

Antes de copiar reglas del tema Ipanema, se usan sus valores medidos: no se copia su código base.
