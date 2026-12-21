# Hosting the dry-run bot

`src/server` runs the app's own strategies in Node, around the clock, without a browser tab. It is built for [Railway](https://railway.com), but the `Dockerfile` runs anywhere.

**It cannot place real orders.** It never reads exchange credentials, dry run is forced on, and it refuses to start with `DRY_RUN=false`. Do not put exchange keys or any `VITE_*` secret on the server.

## What runs

| Strategy | Hosted | Why |
|:--|:--|:--|
| Crypto Up/Down (`btc-updown`) | Yes, by default | Public market data and coin prices |
| Mean Reversion (`mean-reversion`) | Yes, by default | Public coin prices |
| LLM Prediction (`llm-prediction`) | Only with `OPENROUTER_API_KEY` | Each analysis costs money |
| Microstructure Momentum | No | Its signal needs the exchange's live order-book feed, which needs an API key |

Without the live order-book feed, Up/Down positions are held until their window ends, and the server scans every 5 seconds instead of every second to stay under the exchange's rate limit.

## Settings

| Variable | Default | |
|:--|:--|:--|
| `STATUS_PASSWORD` | none | Password of the status page (any user name). Without it the page is off |
| `STRATEGIES` | `btc-updown,mean-reversion` | |
| `COINS` | `BTC,ETH,SOL` | `XRP` works for Up/Down only |
| `PAPER_BALANCE_USD` | `100` | Pretend balance used for sizing and risk checks |
| `DAILY_LOSS_LIMIT_USD`, `WEEKLY_LOSS_LIMIT_USD` | `50`, `150` | Penny mode applies a fifth of these |
| `MAX_LOSSES_IN_A_ROW` | `20` | The app's own limit is 5, which cheap Up/Down bets reach often and would stop the recording |
| `RESUME_AFTER_HALT_MIN` | `60` | Pause after the risk manager stops trading |
| `DATA_DIR` | `/data` in the image | Where history is saved |

## Railway

One service built from the `Dockerfile`, with:

- a volume mounted at `/data`, so history survives restarts and deploys
- exactly **one** replica (two would keep separate books)
- health check path `/health`
- a US region, since Polymarket US and Binance.US serve US traffic

State is saved every minute and on shutdown. `/health` is public; `/` and `/api/status` need the password.

## Run it locally

```bash
npm run build:server
STATUS_PASSWORD=test npm run start:server   # http://localhost:8080
```

Node ignores `HTTPS_PROXY` unless `NODE_USE_ENV_PROXY=1` is set.
