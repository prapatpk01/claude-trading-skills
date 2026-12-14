# Trading Bot Command Center

Read-only monitoring service for the three independent Railway trading bots.

## Safety boundary
- Does not call trading/exchange APIs.
- Does not expose start/stop/pause/order/position-control endpoints.
- Does not modify or redeploy the existing bot services.
- Bot telemetry is blank until each bot sends an authenticated heartbeat.
- Current telemetry storage is in-memory and resets on service restart. Connect persistent storage (recommended: Supabase) before relying on long-term history.

## Deploy on Railway
1. Create a separate Railway project and deploy this folder as its own service.
2. Set service root directory to `/bot-command-center`.
3. Set environment variable `BOT_INGEST_TOKEN` to a long random secret (at least 32 bytes).
4. Optional: `STALE_AFTER_MS=90000`.
5. Health check: `/api/health`.

## Bot IDs
- `adaptive`
- `ema-hybrid`
- `multi-strategy`

## Heartbeat contract
Send a POST every 15–30 seconds to `/api/heartbeat/{botId}`:

```http
Authorization: Bearer YOUR_BOT_INGEST_TOKEN
Content-Type: application/json
```

```json
{
  "equity": 125.50,
  "balance": 120.00,
  "pnlToday": 1.25,
  "pnlTotal": 5.60,
  "winRate": 61.5,
  "openPositions": 1,
  "tradesToday": 3,
  "dailyDrawdownPct": 0.8,
  "marginUsedPct": 12.0,
  "exchangeConnected": true,
  "lastSignal": "BTC-USDT-SWAP LONG"
}
```

Only include values actually measured by the bot. PnL definitions must be standardized across all three agents before comparing.

## API
- GET `/api/health`
- GET `/api/bots`
- GET `/api/events`
- POST `/api/heartbeat/:botId` (Bearer token required)

No exchange credentials belong in this service.
