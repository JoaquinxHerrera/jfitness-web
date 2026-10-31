# JFitness Store

Web independiente de JFitness. **Corre solo en local y no está publicada.**

## Cómo verla

```bash
npm install
npm run db:setup   # crea la base local y carga los datos iniciales
npm run dev
```

`npm run db:setup` reemplaza el contenido y los productos cargados en la base local por los de `db/seed/`.

## Estructura

- `src/`: páginas, componentes y estilos. Lee sus datos de la base.
- `migrations/`: estructura de la base de datos D1.
- `db/seed/`: datos iniciales. Se usan solo para cargar la base.
- `public/`: archivos públicos. Nunca poner PDF ni originales acá.
- `recursos/`: fotos y logos de trabajo. No se publican.
- `referencia/`: capturas, medidas y textos de Ipanema, solo para consulta.
- `docs/`: requisitos, planes y capturas de revisión.

El proyecto original `jotafitness-web` (Ipanema y Morelia) no se modifica.
