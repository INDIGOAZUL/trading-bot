# Tu tarea de la fase 1

El sistema ya funciona: baja datos, corre backtests y escucha precios en vivo.
Lo que falta es **tu estrategia**. Son dos funciones y las escribís vos.

## 1. `sma()` en `src/strategies/indicators.ts`
La media móvil simple: el promedio de los últimos N precios.

## 2. `smaCross` en `src/strategies/smaCross.ts`
Compra cuando la media rápida cruza hacia arriba a la lenta; vende cuando cruza hacia abajo.
Las reglas exactas están en el comentario del archivo.

## Cómo saber si está bien
```bash
npm run test:tarea      # tus tests: al principio fallan 10, la meta es 0
npm test                # los del sistema: tienen que seguir en verde
npx tsc --noEmit        # que TypeScript no se queje
```

## Cuando pase todo, probala con datos reales
```bash
npm run backtest -- --symbol=BTCUSDT --interval=1h --strategy=sma-cross:20:50
npm run backtest -- --symbol=BTCUSDT --interval=1h --strategy=buy-and-hold
```
Compará las dos tablas. Pregunta para pensar (no hay respuesta única):
¿le ganó a "comprar y aguantar"? ¿Cuánto se comieron las comisiones? ¿Qué pasa con 10:30 o con velas de 4h?

## Reglas del juego
- Escribilo vos. Si te trabás, preguntame **qué** no entendés, no pidas la solución:
  te doy pistas y te reviso el código como un compañero senior.
- Cuando termines, hacé commit vos (así el historial de GitHub muestra tu trabajo).
