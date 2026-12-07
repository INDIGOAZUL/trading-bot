# trading-bot

A crypto/stock trading bot built as a full system, not a script:
market data ingestion, a no-look-ahead backtester, live streaming with
reconnect/back-fill, and (next phases) paper trading, risk controls,
order reconciliation and on-chain execution on EVM.

> Personal learning project. No real money is traded. Nothing here is financial advice.

## Status

| Phase | Scope | Status |
|---|---|---|
| 1 | Historical data, backtest engine, first strategy, live price feed | 🚧 in progress |
| 2 | Paper trading (Alpaca: stocks + crypto), risk manager, trade ledger, reconciliation, Telegram alerts | planned |
| 3 | EVM: Uniswap swaps on a local mainnet fork (Anvil + viem), Solidity executor contract with Foundry tests, Sepolia deploy | planned |
| 4 | Write-up, metrics, demo | planned |

## Design

```
            REST (history, back-fill)          WebSocket (live closed candles)
                     │                                     │
                     ▼                                     ▼
              src/data/binance.ts ◄──────────── src/live/klineStream.ts
                     │                          in-order · exactly-once · no gaps
                     ▼                                     │
            src/backtest/engine.ts                         │
                     ▲                                     ▼
                     └──────── Strategy.onCandle(history) ─┘
                               same code in backtest and live
```

Key decisions:

- **No look-ahead.** A signal computed on candle *i* (closed) is filled at the
  **open of candle i+1**, with fees and slippage. Tests enforce it.
- **One strategy interface** for backtest and live, so what you test is what runs.
- **Idempotent live feed.** Candles are keyed by `openTime`; duplicates are dropped,
  deliveries are serialized, and after a reconnect the gap is back-filled over REST
  before new live candles are processed. A stale-connection watchdog forces reconnects.
- **Public market data only** (`data-api.binance.vision`): no API keys in phase 1.

## Usage

Requires Node 20+.

```bash
npm install
npm run fetch -- --symbol=BTCUSDT --interval=1h --days=365
npm run backtest -- --symbol=BTCUSDT --interval=1h --strategy=buy-and-hold
npm run backtest -- --symbol=BTCUSDT --interval=1h --strategy=sma-cross:20:50
npm run live -- --symbol=BTCUSDT --interval=1m --strategy=sma-cross:5:20   # prints signals, places no orders
npm test
```

Backtest options: `--cash=10000 --fee=0.001 --slippage=5` (bps).

Metrics: total return vs. buy & hold, max drawdown, trades, win rate,
time in market, annualized Sharpe, fees paid.

## Layout

```
src/types.ts                Candle, Signal, Strategy
src/data/binance.ts         REST client: paging, retries/backoff, parsing, dedupe
src/live/klineStream.ts     WebSocket feed with reconnect, back-fill, watchdog
src/backtest/engine.ts      Simulation + metrics
src/strategies/             buy-and-hold (baseline), sma-cross, indicators
scripts/                    fetch / backtest / live CLIs
test/                       unit tests (vitest)
```
