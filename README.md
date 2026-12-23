# ripio-btc-bot (`BTC_USDC`)

Bot híbrido de trading automatizado en **TypeScript (Node.js v24+ + `node:sqlite`)** conectado a la API oficial de **Ripio** (**Ripio Wallet** por defecto con `RIPIO_VENUE=wallet`, o **Ripio Trade** con `RIPIO_VENUE=trade`), diseñado para **minimizar el riesgo** y operar con control remoto privado desde Telegram.

## Características principales

- **Modo `paper` por defecto (`LIVE_TRADING=false`)**: simula ejecuciones contra datos reales en vivo del WebSocket de Ripio antes de arriesgar capital.
- **Estrategia `DipLadderStrategy`**: el capital descansa en `USDC`, compra únicamente en caídas escalonadas (`-3%`, `-6%`, `-10%`, `-15%`) respecto al máximo móvil de 168h y vende cada tramo de forma independiente en profit neto.
- **Nunca vende a pérdida automáticamente**: el *kill-switch* diario (`MAX_DAILY_LOSS_PCT`) solo pausa nuevas compras, manteniendo intactas las órdenes Take-Profit abiertas.
- **Filtro de Régimen Macro (`MacroRegimeService`)**: calcula `SMA 200` diaria con histéresis ±2% usando velas cerradas públicas de Kraken / Coinbase. En régimen `BEAR`, desactiva compras superficiales (`< 10%`) y mantiene vivas las ventas en Take-Profit.
- **Aislamiento de riesgo y órdenes**: presupuesto máximo configurable (`MAX_CAPITAL_USDC`), prefijo de identificación (`BOT_ID_PREFIX`) y persistencia transaccional en SQLite (`node:sqlite` en modo `WAL`).
- **Control remoto privado vía Telegram**: restringido a un único `TELEGRAM_CHAT_ID` con confirmación en dos pasos para activar modo `LIVE`.

## Requisitos

- **Node.js v24+** (usa `node:sqlite` nativo, sin dependencias C++ ni `node-gyp`).

## Instalación rápida

```bash
npm install
cp .env.example .env
```

Completa tus credenciales en `.env` (nunca subas `.env` al repositorio).

## Comandos principales

- `npm run doctor`: diagnóstico 100% solo lectura (reloj, par `BTC_USDC`, firma HMAC, saldos, fees/rates, WebSocket, régimen macro).
- `npm run backtest`: simula la estrategia sobre ~2 años de velas diarias reales.
- `npm run dev`: inicia el bot en modo continuo (`paper` por defecto).
- `npm run status`: muestra el estado persistido en SQLite (`data/bot.db`).
- `npm run cancel-bot-orders`: cancela únicamente las órdenes abiertas creadas por el bot.
- `npm run typecheck`: verifica tipos con TypeScript (`tsc --noEmit`).
- `npm test`: ejecuta la suite de tests (Vitest).
- `npm run daemon:start | daemon:stop | daemon:restart | daemon:status | daemon:logs`: gestión del servicio en segundo plano en Windows (`scripts/`).

## Control remoto por Telegram (opcional)

Configura `TELEGRAM_BOT_TOKEN` y `TELEGRAM_CHAT_ID` en `.env` (puedes obtener tu `chat_id` privado con `node scripts/detect-telegram-chat.mjs` tras enviar `/start` a tu bot).

Comandos disponibles:
- `/status` — estado actual, régimen macro, precio y tramos activos
- `/balance` — saldos disponibles
- `/orders` — órdenes abiertas del bot
- `/pause` / `/resume` — pausar o reanudar nuevas compras
- `/cancel_bot_orders` — cancelar órdenes abiertas del bot
- `/set_tp <PRECIO>` — ajustar Take-Profit del lote manual
- `/conservador` — perfil conservador (en régimen `BEAR` solo opera `-10%` y `-15%`)
- `/agresivo` — perfil agresivo (habilita `-3%` y `-6%` también en `BEAR`)
- `/live` y `/confirm_live <CODIGO>` — activar modo real con confirmación en dos pasos
- `/paper` — volver a modo simulación
- `/help` — listar comandos

## Despliegue 24/7

Con Docker:

```bash
docker compose up -d --build
```

O con `systemd` en Linux usando la plantilla `deploy/bot-btc.service`.

## Seguridad y aviso de riesgo

- **Nunca commitees** `.env`, `data/`, `logs/` ni archivos `*.db` (ya están bloqueados en `.gitignore` y `.dockerignore`).
- Rota tus API keys de Ripio y tu token de Telegram periódicamente o si sospechas exposición.
- Este software se entrega tal cual, con fines educativos y de automatización personal. No constituye asesoramiento financiero.
