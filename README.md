# ShipStation Etsy Cleaner - Railway Setup

Automatically removes "Pictures: https://..." lines from item options on Etsy orders so they do not appear on packing slips.

## Railway Setup

### 1. Create a new service

In your existing Railway project:
- New → GitHub Repo (push the code to GitHub first), or
- New → Empty Service → connect via CLI

**Alternative: Deploy via Railway CLI**
```bash
cd cleaner-railway
railway login
railway init   # select existing project
railway up
```

### 2. Add environment variables

Railway dashboard → Service → Variables:

| Variable | Value |
|---|---|
| `SS_API_KEY` | ShipStation API key |
| `SS_API_SECRET` | ShipStation API secret |
| `BACKFILL_DAYS` | `2` (optional) |
| `MAX_RUNTIME_MS` | `600000` (optional, 10 min) |

### 3. Set the cron schedule

Service settings → Settings → Cron Schedule:
```
*/15 * * * *
```

This runs every 15 minutes. Other examples:
- `*/10 * * * *` every 10 minutes
- `*/30 * * * *` every 30 minutes
- `0 */1 * * *` every hour

### 4. Create the tag in ShipStation (if missing)

ShipStation → Settings → Orders → Order Tags → create a tag named `options_cleaned`.

### 5. Test it

To trigger the first run manually:
- Railway dashboard → Service → Deployments → latest deployment → "Run Now"
- Watch the output in the Logs tab

## Local Testing

```bash
export SS_API_KEY=xxx
export SS_API_SECRET=xxx
npm start
```

## Logs

Railway dashboard → Service → Logs

Expected output:
```
[0s] =================================
[0s] ShipStation Cleaner starting (mode: incremental)
[0s] =================================
[1s] [1/3] Fetching Etsy store IDs...
[2s]   -> Found 51 Etsy stores
[3s] [2/3] Resolving tag 'options_cleaned'...
[3s]   -> Tag ID: 122859
[3s] [3/3] Scanning stores...
[5s] [Store 1/51] storeId=485802
[5s]   [awaiting_shipment] page 1: 3 orders
[7s]     + 4068295670
[9s]     + 4068295671
[11s]   summary: 3 scanned, 2 cleaned
...
[180s] DONE (180 seconds)
[180s]   Scanned    : 47
[180s]   Cleaned    : 32
[180s]   Skipped    : 15
[180s]   Errors     : 0
[180s]   Timed out  : no
```

## Notes

- **Idempotent**: never re-processes the same order (thanks to the `options_cleaned` tag)
- **Resume-safe**: if a run times out, the next cron run picks up the remaining orders (sorted by ModifyDate ASC)
- **Rate limit**: 1.6 second sleep stays within ShipStation's 40 req/min limit
- **Shipped orders are skipped**: ShipStation API rejects updates to shipped/cancelled orders; only `awaiting_shipment` and `on_hold` are eligible
