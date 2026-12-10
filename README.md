# trading-bot

A crypto/stock trading bot built as a full system, not a script:
market data ingestion, a no-look-ahead backtester, live streaming with
reconnect/back-fill, and (next phases) paper trading, risk controls,
order reconciliation and on-chain execution on EVM.

> Personal learning project. No real money is traded. Nothing here is financial advice.

## Status

| Phase | Scope | Status |
|---|---|---|
| 1 | Historical data, backtest engine, first strategy, live price feed | ✅ done |
| 2a | Risk controls (position sizing, stop-loss, drawdown kill switch) and walk-forward validation | ✅ done |
| 2a+ | Alternative data (Fear & Greed index, futures funding rates) joined without look-ahead; 9 years of history; results by year | ✅ done |
| 2a++ | "Risk-off" strategy: invested by default, out only on danger (trend break with hysteresis band, overheated sentiment) | ✅ done |
| 2b-1 | Live paper trading on a local simulated broker: event-sourced ledger, idempotent orders, crash recovery, reconciliation, daily order cap, Telegram alerts | ✅ done |
| 2b-2 | Alpaca adapter (paper only, enforced), pending/partial fills, stock data from Alpaca, symbol normalization | ✅ done |
| 3a | Solidity `SwapExecutor` (Foundry): bounded on-chain execution on Uniswap V3; unit, fuzz and mainnet-fork tests | ✅ done |
| 3b | TypeScript bot trades through the contract with viem (`OnchainBroker`): on-chain idempotency, simulate-before-send, Anvil-fork demo on real Uniswap | ✅ done |
| 3c | Sepolia testnet: Foundry deploy script (owner in an encrypted keystore, bot key only in `.env`), bot in `--network=sepolia` mode, read-only status script | ✅ live on Sepolia |
| 4 | Read-only web dashboard rebuilt from the ledgers (no framework, no keys) | ✅ done |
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
- **Walk-forward validation.** Parameters are chosen on a training window and
  scored on the next, unseen window, rolling forward. Only the stitched
  out-of-sample result counts; in-sample numbers are treated as marketing.
- **Risk is part of the engine**, not the strategy: position sizing, intrabar
  stop-loss (gaps fill at the open, not at the stop), and a drawdown kill switch
  that flattens and stops trading.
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

Backtest options: `--cash=10000 --fee=0.001 --slippage=5` (bps), `--start=YYYY-MM-DD` (measure from a date, earlier candles used only as warmup).
Risk options (backtest and walk-forward): `--fraction=0.5 --stop=0.05 --halt=0.25`.

```bash
npm run fetch -- --symbol=BTCUSDT --interval=1h --days=1095
npm run walkforward -- --symbol=BTCUSDT --interval=1h --train-days=180 --test-days=30 --objective=sharpe

# alternative data + sentiment strategy (daily candles)
npm run fetch -- --symbol=BTCUSDT --interval=1d --days=3500
npm run fetch:alt -- --symbol=BTCUSDT
npm run walkforward -- --symbol=BTCUSDT --interval=1d --family=fear-greed --from=2018-02-01 --train-days=730 --test-days=90
```

Add `--folds=yes` to print every test window.

## Findings so far (BTC/USDT, 1h, Dec 2023 – Dec 2026, 0.1% fee + 5 bps slippage)

| Test | Result | Buy & hold |
|---|---|---|
| SMA 50/200 + 5% stop, **in-sample** (params picked on the same data) | **+32.0%** | +5.4% |
| SMA cross, **walk-forward** (16 param sets, re-tuned monthly on 180 days) | −11.3% | −12.3% |
| Same + 5% stop | −8.2% | −12.3% |
| Same + 5% stop + 50% position size | −1.5% (max DD 21% vs 40%) | −12.3% |

### Nine years (Aug 2017 – Dec 2026), out-of-sample only

| | SMA cross (1h, monthly re-tune) | Fear & Greed + trend/funding filters (1d, quarterly re-tune) | Buy & hold, same windows |
|---|---|---|---|
| Total | +64.2% | +42.5% | +467.9% / +802.7% |
| Worst year | 2018: −47.6% (b&h −61.0%) | 2026: −17.3% | 2018: −61.0% |
| 2022 bear market | −33.0% (b&h −37.4%) | −14.1% (b&h −48.7%) | |
| Max drawdown | 66.7% | 40.3% | |

(The two strategies are tested on different windows: Fear & Greed data starts
in 2018 and needs two years of training, so its first test window is 2020.)

Over full cycles neither strategy comes close to simply holding BTC: both sit
out large parts of the bull runs. Their value shows up only in crashes
(2018, 2022), where they lose much less. That points to the next hypothesis:
invert the logic, stay invested by default and step aside only on danger
signals, instead of waiting for a perfect entry.

### Inverting the logic: invested by default, out only on danger

Same period for everyone (Mar 2018 – Dec 2026, daily candles; earlier data used
only as warmup), fees and slippage included:

| Rule | Return | Max drawdown | Sharpe | Trades |
|---|---|---|---|---|
| Buy & hold | +311% | 76.6% | 0.57 | 0 |
| **200-day average, textbook rule (not tuned on this data)** | **+546%** | **64.4%** | **0.71** | 33 |
| 200-day average + 2% band | +859% | 53.8% | 0.82 | 17 |
| 200-day average + 5% band | +743% | 55.4% | 0.78 | 12 |
| Same rules re-tuned every quarter (walk-forward, 31 sets) | +251% / +473%* | ~70% | 0.62 / 0.74* | |

\* by objective: Sharpe / total return.

What this says, and what it does not:

- The first result in this repo that beats holding on **both** return and risk is
  the simplest one: a fixed, widely published rule (stay in BTC while it is above
  its 200-day average). The band variants are better still, but the band was
  picked from three tries, so treat them as "robust to the band", not as the answer.
- **Re-optimizing every quarter made it worse.** Constantly re-picking parameters
  chased noise and switched rules at bad moments. A simple rule held steady beat
  a "smarter" adaptive one.
- Caveats: one asset, ~3 market cycles, only 12–33 trades, so the sample is small.
  And the 200-day rule is famous partly *because* it worked before, which is a
  quieter form of hindsight. Next step: test the same fixed rule, unchanged, on
  other assets (ETH, stocks via Alpaca) before trusting it.

### Out-of-sample by asset: the same fixed rule on other coins

`npm run compare -- --symbols=BTCUSDT,ETHUSDT,BNBUSDT,LTCUSDT,XRPUSDT,ADAUSDT --interval=1d`
(daily, each coin from its first date with 200 days of history, no parameter changed):

| Asset | Buy & hold | 200-day rule | Sharpe (hold → rule) | Max DD (hold → rule) |
|---|---|---|---|---|
| BTC | +313% | **+546%** | 0.58 → **0.71** | 77% → **64%** |
| ETH | +68% | **+754%** | 0.49 → **0.72** | 90% → **74%** |
| ADA | +81% | **+853%** | 0.56 → **0.74** | 96% → **85%** |
| BNB | **+3497%** | +1750% | **0.91** → 0.83 | 76% → 76% |
| LTC | −56% | −42% | **0.33** → 0.21 | 92% → 89% |
| XRP | **+52%** | −39% | **0.53** → 0.28 | 83% → 92% |

The rule improved risk-adjusted returns on 3 of 6 coins and hurt on 3. It is
not a universal law: it helps most on the two largest assets, and on altcoins
drawdowns stay huge (74–92%) because their crashes are faster than a 200-day
average can react to. Also a survivorship caveat: these are coins still listed
today; coins that died are not in the sample, which flatters buy & hold.

### Same fixed rule on US ETFs (Alpaca data, Oct 2016 – Dec 2026, no commission, 2 bps slippage)

| ETF | Buy & hold | 200-day rule | Max DD (hold → rule) | Sharpe (hold → rule) |
|---|---|---|---|---|
| SPY (S&P 500) | +294% | +161% | 34% → **19%** | 1.02 → 1.02 |
| QQQ (Nasdaq 100) | +490% | +330% | 35% → **23%** | 1.06 → **1.12** |
| IWM (small caps) | +155% | +67% | 41% → 32% | **0.63** → 0.50 |
| DIA (Dow) | +238% | +110% | 37% → 21% | **0.94** → 0.81 |
| TLT (long bonds) | −18% | −23% | 48% → 47% | **−0.07** → −0.24 |
| GLD (gold) | +189% | +122% | 35% → 29% | **0.86** → 0.75 |

On stocks the rule behaves like **insurance**: it cut the worst drawdown on
every equity ETF (by up to ~45%), but paid for it with much lower returns, and
risk-adjusted returns were flat or worse. On BTC and ETH it improved both. The
honest summary: a trend filter fits volatile, strongly trending assets; on broad
stock indices it is a drawdown-control tool, not a return enhancer.
Caveats: idle cash is assumed to earn 0% (real T-bills paid ~4–5% in 2023–2026,
which would help the rule), and Sharpe here is annualized with 365 days for
every asset, which overstates stock Sharpe equally for both columns.

Takeaways (3-year test): the attractive in-sample number does not survive out-of-sample;
moving-average crossovers show no real edge here. What the risk layer does
change is the *shape* of the losses: smaller size and stops cut the drawdown
roughly in half. Next steps are better hypotheses, not more parameter tuning.

Metrics: total return vs. buy & hold, max drawdown, trades, win rate,
time in market, annualized Sharpe, fees paid.

## Live paper trading: the safety model

```
closed candle ─► Strategy ─► Trader ─► Broker (PaperBroker today, Alpaca next)
                               │  ▲
              write-ahead ▼    │  │ reconcile after every order and at startup
                         Ledger (append-only JSONL) ──► Telegram alerts
```

| Failure | What the bot does | Test |
|---|---|---|
| Same candle delivered twice | One decision per candle, keyed by `openTime` | `the same candle never trades twice` |
| Broker accepts the order but the reply is lost | Asks the broker for the `clientOrderId` before retrying; ids are deterministic so a retry can never create a second order | `a lost reply does not create a second order` |
| Process crashes mid-order | `order_submitted` is written before the call; on restart, in-flight orders are settled from the broker | `settles an order left in flight by a crash` |
| Restart | State is rebuilt by replaying the ledger; old candles are ignored | `after a restart, state comes back from the ledger` |
| Account changed behind the bot's back | Ledger and broker disagree → halt + alert, no more trading | `halts and alerts when the broker disagrees` |
| Runaway loop | Hard cap on strategy orders per day → halt (the brakes below still work) | `enforces the daily order limit` |
| Order accepted but not filled yet (market closed) | No new decisions and no reconciliation until it is final; partial fills counted from filled quantity | `waits for an accepted order…`, `a partial fill…` |
| Broker takes the fee out of the asset | A shortfall within `feeTolerance` is booked as an explicit `adjust` event and alerted; anything else halts | `a small shortfall is adjusted as a fee…` |
| Any halt | Survives restarts; trading resumes only with an explicit, logged human `--resume=yes` | `a halt survives restarts until a human resumes it` |

**Live brakes.** `--stop=0.2` sells the position 20% below its entry;
`--halt=0.3` sells and stops trading when the bot's equity is 30% below its peak.
Both are off by default and are checked on every price update (about every 2
seconds), not once per candle.

| Failure | What the brakes do | Test |
|---|---|---|
| Many prices arrive while the broker is slow | Brakes and strategy share one queue: one sale | `a burst of prices…`, `never talk to the broker at the same time` |
| Connection lost during the sale | Keep trying with the same order id, so it can only sell once | `keeps trying through an outage…` |
| Crash after deciding to sell | The decision is in the ledger and continues on restart | `an exit interrupted by a crash…` |
| Broker rejects the sale | 5 attempts, 30 s apart, then halt and ask for a human | `a rejected sale is retried…` |
| Ledger and broker disagree | Do not sell on doubtful numbers; alert | `does not sell when the books do not match` |
| Money is withdrawn from the account | Equity comes from the bot's own fills, so it is not a loss | `a withdrawal… is not mistaken for a loss` |
| Prices stop arriving while holding | Alert after 5 minutes | `alerts once when prices stop` |

Limits: the brakes run inside the bot, so **they do nothing while it is off**; a
fast crash can fill well below the stop; and they are not available on-chain,
where the test pools do not follow the live price. A kill switch is not free
either: with the 200-day rule (3% band) and all the money in each trade,
`--halt=0.25` fired on the first BTC trade in 2018 and ended at −29%, while the
same rule without it finished at +714%. Position size has to be chosen first.

**A real incident, caught by design.** The first live run on Alpaca's paper
account bought 0.103098 BTC. On restart, reconciliation found 0.102840 at the
broker and halted: Alpaca charges its crypto fee (0.25%) in the asset after the
fill, which the adapter had wrongly assumed was already netted. Nothing was
traded on the bad state; the fix is the explicit fee adjustment above, and the
resume was recorded in the ledger.

```bash
cp .env.example .env    # Alpaca paper keys + optional Telegram alerts (never committed)
npm run paper -- --symbol=BTCUSDT --interval=1m --strategy=sma-cross:5:20 --cash=10000            # local simulated account
npm run alpaca:check                                                                                   # verify keys (prints status only)
npm run paper -- --broker=alpaca --symbol=BTCUSDT --trade-symbol=BTC/USD --interval=1m \
                 --strategy=sma-cross:5:20 --fraction=0.05                                            # Alpaca PAPER account
npm run fetch:stocks -- --symbols=SPY,QQQ --start=2016-01-01                                           # daily ETF data
```

The Alpaca adapter refuses any endpoint other than paper. Orders that are
accepted but not yet filled (e.g. stocks outside market hours) stay "in flight":
the trader makes no new decisions and skips reconciliation until the broker
reports a final state, and partial fills update the position from the filled
quantity.

## Layout

```
src/types.ts                Candle, Signal, Strategy
src/data/binance.ts         REST client: paging, retries/backoff, parsing, dedupe
src/data/altData.ts         Fear & Greed + funding rates, joined by publication time
src/live/klineStream.ts     WebSocket feed with reconnect, back-fill, watchdog
src/backtest/engine.ts      Simulation + metrics
src/broker/                 Broker interface, PaperBroker, AlpacaBroker
src/trader/                 Trader (live loop) and event-sourced ledger
src/notify/                 Telegram / console alerts
src/strategies/             buy-and-hold (baseline), sma-cross, indicators
src/research/               walk-forward analysis, parameter grids
scripts/                    fetch / backtest / live CLIs
test/                       unit tests (vitest)
```

## On-chain execution (Phase 3a): `contracts/`

`SwapExecutor.sol` holds the funds and lets the bot's hot key swap them on
Uniswap V3, but only inside limits set by a cold owner key. It is the same
safety model as the off-chain trader, enforced by the contract instead of by trust:

| Threat | Contract rule | Test |
|---|---|---|
| Price moves / sandwich attack | Every swap needs a non-zero minimum output | `test_slippageProtection`, `test_zeroMinOutRejected` |
| Malicious or buggy router | Output measured from the contract's own balance change, not the router's return value | `test_doesNotTrustRouterReturnValue` |
| Transaction stuck in the mempool | Deadline checked on-chain | `test_deadline` |
| Stolen bot key | Bot can only swap allowlisted tokens up to a per-trade cap, and can never withdraw; owner can rotate it | `test_operatorCannotWithdraw`, `test_operatorCannotConfigureTokens`, `test_strangerCannotSetOperator`, `test_capPerTrade`, `test_ownerRotatesCompromisedOperator` |
| Leftover approvals | Exact approval per swap, reset to zero after | `test_noAllowanceLeftAfterPartialPull`, `test_usdtStyleTokenWithLeftoverAllowance` |
| Re-entrancy | Lock on swap and withdraw | `test_reentrancyBlocked` |
| Emergency | Owner **or** bot can pause; only the owner can resume | `test_killSwitch_operatorPauses_onlyOwnerResumes` |
| Any input combination | Fuzz (512 runs): never more than the cap, never less than the minimum, a failed swap moves nothing | `testFuzz_boundsHold` |

**Do the tests notice when a protection is missing?** `npm run test:mutation`
removes each check, modifier and key state change from a temporary copy of the
contract, one at a time, and requires at least one test to fail. The first
version of this check found 9 of 22 protections that no test covered (among them
"only the owner can change the bot"), and a wider one found that the final
allowance reset was not covered either. The contract was right; the tests were
not. Now all 37 removals are caught, and CI runs it on every push. This covers
removed protections only, not every possible bug, and it is not an audit.

Fork tests run the contract against **real mainnet state** (WETH, USDC, the
0.05% Uniswap V3 pool, QuoterV2) on a local fork; nothing is broadcast:

```bash
cd contracts
forge test                                                             # unit + fuzz
ETH_RPC_URL=https://ethereum-rpc.publicnode.com forge test --match-contract Fork -vv
```

Example run: quoted 1,438.09 USDC for 1 WETH, received 1,438.09 USDC with a 0.5%
slippage bound; a minimum 10% above the quote reverted and moved nothing.

## The bot on-chain (Phase 3b)

`src/broker/onchain.ts` implements the same `Broker` interface as the local and
Alpaca brokers, so the Trader (ledger, crash recovery, reconciliation, halts)
runs unchanged against the contract:

- **On-chain idempotency.** `orderId = keccak256(clientOrderId)` is passed to
  `swap()`, and the contract refuses an id it has already executed. A retry after
  a lost reply, or a restart, can never trade twice, even if our own code is wrong.
- **The chain is the source of truth after a crash.** `getOrder` looks up the
  `Swapped` event for that order id.
- **Simulate before send.** Every swap is simulated first; a revert (paused, cap,
  slippage, expired) becomes a `rejected` order without spending gas or burning
  the id. Errors are decoded to the contract's custom error names.
- **Slippage from a live quote.** `minAmountOut` = Uniswap QuoterV2 quote minus
  `--max-slippage-bps` (default 50 = 0.5%).
- **Chain allowlist.** The broker refuses any chain other than Anvil (31337) and
  Sepolia (11155111). The setup script refuses anything but 31337: a mainnet fork
  started without `--chain-id 31337` reports chain id 1 and is rejected.

```bash
# terminal 1: local copy of Ethereum mainnet (nothing is ever broadcast)
anvil --fork-url https://ethereum-rpc.publicnode.com --chain-id 31337
# terminal 2
(cd contracts && forge build)
npm run onchain:setup        # deploy SwapExecutor, fund it with USDC bought on the real pool in the fork
npm run paper -- --broker=onchain --symbol=ETHUSDT --trade-symbol=WETH/USDC --interval=1m --strategy=buy-and-hold --fraction=0.1
```

Example run: the bot bought 0.6965 WETH at 1,435.66 USDC through the contract;
restarting it recovered the position from the ledger, found the order on-chain,
sent nothing new, and reconciled the ledger with the contract's balances.

`test/onchain.test.ts` runs the whole stack against a throwaway Anvil chain with
mock tokens and router (offline, in CI): Trader buys and sells through the
contract, a restart does not duplicate, a replayed order id is rejected by the
contract itself, and pause/cap become rejected orders with no transaction sent.
Note: Anvil's default accounts are public test keys and only used locally.

**Two bugs found by running it live, both fixed with a test first:**

1. *Concurrent candles could double-buy.* The live feed called `onCandle`
   without waiting for the previous call. After a reconnect the stream
   back-filled 38 candles at once, and with a slow broker (a blockchain) two
   calls could both see "no position" and both buy. `Trader.onCandle` now runs
   calls one at a time on a promise queue and snapshots the history at call
   time. Test: `two candles delivered back-to-back never place two buys`
   (failed before the fix).
2. *An old ledger matched against a new contract.* A fresh fork redeploys the
   contract to the same address (same deployer, same nonce), so a leftover
   ledger said "0.69 WETH" while the new contract held 0. Reconciliation halted
   the bot, which is the correct behaviour. The fix: every `onchain:setup` gets a
   deployment id, and the bot keeps one ledger per deployment.

The contract also passes `forge lint` with zero warnings. Each finding was fixed
(lock first in `withdraw`, event before the transfer, `vm.getBlockTimestamp()` in
tests) or suppressed inline with the reason written next to it.

## Public testnet (Phase 3c): Sepolia

Two separate wallets, as the contract intends:

| Wallet | Holds | Where the key lives |
|---|---|---|
| **Owner** (cold) | deploys, sets limits, withdraws, unpauses | encrypted Foundry keystore (`cast wallet new --eoa sepolia-owner`), password-protected, never in a file in plain text |
| **Bot** (hot) | can only call `swap()` inside the limits, pays gas | `SEPOLIA_BOT_KEY` in the git-ignored `.env` |

```bash
cd contracts
SEPOLIA_BOT_ADDRESS=0x... forge script script/Deploy.s.sol --rpc-url sepolia --account sepolia-owner --broadcast
cd ..
npm run sepolia:status    # read-only: contract, balances, bot gas, and whether .env's key matches the operator
npm run paper -- --broker=onchain --network=sepolia --symbol=ETHUSDT --trade-symbol=WETH/USDC --interval=1m --strategy=buy-and-hold --fraction=0.5
```

The deploy script refuses any chain but Sepolia and sets testnet-sized caps
(20 USDC / 0.01 WETH per swap). The bot reads the contract address from Foundry's
broadcast record, never from a hand-typed value, and refuses to start if its key
is not the contract's operator.

Honest caveat: Sepolia pools have thin test liquidity and **prices that do not
track the market** (about 45,800 USDC per WETH when ETH traded near 1,430).
Sepolia demonstrates execution and safety on a public chain, not trading returns.

### Live on Sepolia

| What | Link |
|---|---|
| `SwapExecutor` contract, **source verified** on Etherscan and Sourcify (exact match) | [0xfd5a6cad8021e5f53515590d2ca5f97e9aee82fd](https://sepolia.etherscan.io/address/0xfd5a6cad8021e5f53515590d2ca5f97e9aee82fd#code) |
| Bot's first swap (signed by the operator key, executed through the contract on Uniswap V3) | [0xcc5fdd58…136a](https://sepolia.etherscan.io/tx/0xcc5fdd58c15d5f2ffd6a39ceefcd97997b65208cc7c7f8ca999841acab39136a) |

The bot bought 0.0003996 WETH with 18.31 test USDC (20% of the contract's
balance, inside the 20 USDC per-swap cap). Restarted, it found the order on-chain
by its order id, sent nothing new, and reconciled the ledger with the contract's
balances. The Circle USDC faucet did not deliver during setup, so
`script/Fund.s.sol` lets the owner swap a little test ETH for USDC on Uniswap
(quoted minimum, never "any price") and send it to the contract.

Rehearsal: before using real testnet keys, the whole flow ran on a local fork of
Sepolia with Anvil's public test keys: deploy, fund, buy through the contract,
restart without a duplicate order. It found one more bug, fixed test-first: with
no cash the bot sent a zero-sized order every candle, which would have used up
the daily order limit and halted it. Buys below `minNotional` are now skipped.

## Dashboard (Phase 4)

![Dashboard showing the Alpaca paper run](docs/dashboard.png)

```bash
npm run dashboard    # http://localhost:4173, updates every 5 seconds
```

Shows every bot that has a ledger in `data/`: status, position, average cost,
profit and loss, the prices the bot saw with its fills, orders (Sepolia ones link
to Etherscan) and the safety log (reconciliations, halts, fee adjustments, resumes).

- **One source of truth.** The page is computed from the same append-only ledger
  the trader recovers from, so it needs no database and no broker connection.
- **Cannot trade or leak a key.** The server never loads `.env`, answers only GET
  from a fixed list of routes, listens on 127.0.0.1 and rejects any other `Host`
  (DNS rebinding). Ledger text is inserted as text, never as HTML, under a strict CSP.
- **Does not invent data.** The price line breaks where the bot was off, and profit
  and loss is hidden when fills come from a market unrelated to the signal feed
  (Sepolia pools).
- "Stopped" means no ledger event for 2.5 candles. Prices are the last the bot saw,
  not a separate live quote.
