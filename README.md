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
[3s]   -> Weight tag 'weight_set' ID: 130809
[3s]   -> Weight LIVE, default 4oz, rules: sweatshirt|crewneck|hoodie=16oz
[3s] [3/3] Scanning orders...
[3s]   Date filter: modifyDate >= 2026-11-26
[4s] [awaiting_shipment] page 1: 76 orders, 76 from Etsy stores
[4s]     ~ 4068295670 weight 4oz -> 16oz (1x16oz (sweatshirt|crewneck|hoodie))
[4s]     + 4068295670
[6s]     + 4068295671
[11s]   [awaiting_shipment] summary: 76 scanned, 49 cleaned
...
[180s] DONE (180 seconds)
[180s]   Scanned    : 47
[180s]   Cleaned    : 32
[180s]   Skipped    : 15
[180s]   Non-Etsy   : 0 (ignored)
[180s]   Errors     : 0
[180s]   Timed out  : no
```

## Notes

- **Idempotent**: never re-processes the same order (thanks to the `options_cleaned` and `weight_set` tags)
- **One listing, not one per store**: orders are listed across all stores (2 requests per page of 100) and filtered to Etsy stores in code, instead of 2 requests per store
- **Weights**: only orders that contain at least one item matching `WEIGHT_RULES` (default `sweatshirt|crewneck|hoodie` = 16oz / 1 lb) get a weight. Orders with no matching item (t-shirts, towels, patches...) are not touched and not tagged. Inside a matching order, non-matching items count `DEFAULT_ITEM_OZ` (4oz) each, e.g. 1 sweatshirt + 1 t-shirt = 20oz. Only the weight is written; package and dimensions stay as the automation rules set them. One exception for the service: USPS First Class cannot carry more than 15.99oz (no rate at all), so an order over that limit still on First Class is logged as WARN. Handle the service with a ShipStation automation rule (item name contains Sweatshirt/Crewneck/Hoodie -> weight 1 lb, service UPS Ground Saver). `OVERWEIGHT_SERVICE=carrierCode:serviceCode` can make the script move such orders itself, but it is off by default because a carrier set through the v1 API shows up in the new ShipStation UI with the old carrier and "Shipping service not found". No other service is ever changed. `WEIGHT_DRY_RUN=true` (default) only logs; set it to `false` to write. Orders tagged `weight_set` are never re-weighed, so manual weight edits are kept. `DRY_RUN=true` blocks every write for local testing.
- **Resume-safe**: if a run times out, the next cron run picks up the remaining orders (sorted by ModifyDate ASC)
- **Rate limit**: 1.6 second sleep stays within ShipStation's 40 req/min limit
- **Shipped orders are skipped**: ShipStation API rejects updates to shipped/cancelled orders; only `awaiting_shipment` and `on_hold` are eligible
