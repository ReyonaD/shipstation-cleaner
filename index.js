// ShipStation Etsy Item Options Cleaner
// Railway Cron Job - cleans Pictures URLs from item options on each run
//
// Env vars (Railway Variables):
//   SS_API_KEY        ShipStation API key
//   SS_API_SECRET     ShipStation API secret
//   CLEANED_TAG_NAME  Optional, default "options_cleaned"
//   BACKFILL_DAYS     Optional, default 2
//   MAX_RUNTIME_MS    Optional, default 600000 (10 min)
//   MODE              "incremental" (default) or "full"
//                     incremental = only scan last BACKFILL_DAYS days
//                     full = scan all stores from start, resume-supported

const SS_BASE = 'https://ssapi.shipstation.com';

const CONFIG = {
  apiKey: process.env.SS_API_KEY,
  apiSecret: process.env.SS_API_SECRET,
  cleanedTagName: process.env.CLEANED_TAG_NAME || 'options_cleaned',
  backfillDays: parseInt(process.env.BACKFILL_DAYS || '2', 10),
  maxRuntimeMs: parseInt(process.env.MAX_RUNTIME_MS || '600000', 10),
  mode: process.env.MODE || 'incremental',
  orderStatuses: ['awaiting_shipment', 'on_hold'],

  // ---- Weight ----
  // WEIGHT_ENABLED    "true" to calculate weights (default "true")
  // WEIGHT_DRY_RUN    "true" = only log weight changes, do not write (default "true")
  // WEIGHT_RULES      JSON list, first match wins. Matched against item name, SKU and options.
  //                   default: [{"match":"sweatshirt|crewneck|hoodie","oz":16}]
  //                   Orders with NO matching item are left alone: their weight is not touched
  //                   and they are not tagged (whatever the automation rules set stays).
  // DEFAULT_ITEM_OZ   weight of a non-matching item inside an order that DOES contain a
  //                   matching item, e.g. the t-shirt in "1 sweatshirt + 1 t-shirt" (default 4)
  // WEIGHT_TAG_NAME   tag added after weight is set; orders with it are never re-weighed,
  //                   so manual weight edits in ShipStation are respected (default "weight_set")
  weightEnabled: (process.env.WEIGHT_ENABLED || 'true') === 'true',
  weightDryRun: (process.env.WEIGHT_DRY_RUN || 'true') === 'true' && process.env.DRY_RUN !== 'true',
  defaultItemOz: parseFloat(process.env.DEFAULT_ITEM_OZ || '4'),
  weightRules: JSON.parse(process.env.WEIGHT_RULES || '[{"match":"sweatshirt|crewneck|hoodie","oz":16}]')
    .map((r) => ({ re: new RegExp(r.match, 'i'), oz: Number(r.oz), label: r.match })),
  weightTagName: process.env.WEIGHT_TAG_NAME || 'weight_set',
  firstClassMaxOz: 15.99,

  // ---- Overweight First Class ----
  // USPS First Class Mail cannot carry more than 15.99oz, so a 1 lb sweatshirt left on it
  // gets no rate at all. Orders over the limit that are still on First Class are moved to
  // this carrier/service. Package type and dimensions are not touched. This is the ONLY
  // case where the script changes a service.
  // OVERWEIGHT_SERVICE  "carrierCode:serviceCode", or "off" (default). When off, overweight
  //                     orders are only logged as WARN.
  //                     DEFAULT IS OFF ON PURPOSE: a carrier/service written through the v1 API
  //                     shows up in the new ShipStation UI as the service name with the OLD
  //                     carrier (Stamps.com) and "Shipping service not found"; Get Rate then
  //                     blanks the service. Tested 2026-12-04 with ups_walleted:ups_ground_saver.
  //                     Use a ShipStation automation rule for the service instead.
  overweightService: (() => {
    const v = process.env.OVERWEIGHT_SERVICE || 'off';
    if (v === 'off') return null;
    const [carrierCode, serviceCode] = v.split(':');
    if (!carrierCode || !serviceCode) throw new Error(`OVERWEIGHT_SERVICE must be "carrierCode:serviceCode" or "off", got "${v}"`);
    return { carrierCode, serviceCode };
  })(),

  // DRY_RUN=true blocks ALL writes (option cleaning, weights, tags). For local testing.
  dryRun: process.env.DRY_RUN === 'true',
};

const startTime = Date.now();
const elapsed = () => Math.round((Date.now() - startTime) / 1000);
const log = (msg) => console.log(`[${elapsed()}s] ${msg}`);

if (!CONFIG.apiKey || !CONFIG.apiSecret) {
  console.error('Missing env vars: SS_API_KEY and SS_API_SECRET');
  process.exit(1);
}

const authHeader = 'Basic ' + Buffer.from(`${CONFIG.apiKey}:${CONFIG.apiSecret}`).toString('base64');

// ============== SHIPSTATION API ==============

async function ssRequest(method, path, payload) {
  const url = SS_BASE + path;
  const opts = {
    method,
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/json',
    },
  };
  if (payload !== undefined) opts.body = JSON.stringify(payload);

  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, opts);

    if (res.status === 429) {
      const reset = parseInt(res.headers.get('X-Rate-Limit-Reset') || '10', 10);
      log(`Rate limited, waiting ${reset}s...`);
      await sleep((reset + 1) * 1000);
      continue;
    }

    if (res.ok) {
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    }

    const errText = await res.text();
    throw new Error(`ShipStation ${method} ${path} HTTP ${res.status}: ${errText}`);
  }
  throw new Error('Rate limit exceeded, giving up');
}

async function resolveEtsyStoreIds() {
  const stores = await ssRequest('GET', '/stores?showInactive=false');
  return stores
    .filter((s) => /etsy/i.test(s.marketplaceName || '') || /etsy/i.test(s.storeName || ''))
    .map((s) => s.storeId);
}

async function ensureTag(tagName) {
  const tags = await ssRequest('GET', '/accounts/listtags');
  const found = tags.find((t) => t.name === tagName);
  if (found) return found.tagId;
  throw new Error(
    `Tag '${tagName}' does not exist in ShipStation. ` +
    `Create it manually under Settings > Orders > Order Tags.`
  );
}

// Lists orders across ALL stores in one request per page. Filtering by Etsy store
// happens client-side, which turns ~2 requests per store into ~2 requests total.
async function listOrders({ status, page, pageSize, modifyDateStart }) {
  const params = new URLSearchParams({
    orderStatus: status,
    page: String(page),
    pageSize: String(pageSize),
    sortBy: 'ModifyDate',
    sortDir: 'ASC',
  });
  if (modifyDateStart) params.set('modifyDateStart', modifyDateStart);

  const res = await ssRequest('GET', '/orders?' + params.toString());
  return res?.orders || [];
}

async function updateOrder(order) {
  if (CONFIG.dryRun) return null;
  return ssRequest('POST', '/orders/createorder', order);
}

async function tagOrder(orderId, tagId) {
  if (CONFIG.dryRun) return null;
  return ssRequest('POST', '/orders/addtag', { orderId, tagId });
}

// ============== CORE LOGIC ==============

function cleanItemOptions(order) {
  let changed = false;
  let uploadCount = 0;
  if (!order.items?.length) return { order, changed: false, uploadCount: 0 };

  for (const item of order.items) {
    if (!item.options?.length) continue;
    const before = item.options.length;
    const filtered = [];

    for (const opt of item.options) {
      const name = (opt.name || '').toString();
      const value = (opt.value || '').toString();

      // Count uploaded design files before stripping (each Etsy image URL = one file)
      const urlMatches = value.match(/etsystatic\.com/gi);
      if (urlMatches) uploadCount += urlMatches.length;

      // Pictures option (Etsy photo upload field)
      if (/^pictures?$/i.test(name.trim())) {
        changed = true;
        continue;
      }
      if (/etsystatic\.com/i.test(value)) {
        changed = true;
        continue;
      }
      // Standalone "version=0" option
      if (/^version=?\d*$/i.test(name.trim()) || /^version=?\d*$/i.test(value.trim())) {
        changed = true;
        continue;
      }

      // Strip URL or version fragments embedded in value
      let cleanedValue = value
        .replace(/Pictures?:\s*https?:\/\/\S+/gi, '')
        .replace(/https?:\/\/i\.etsystatic\.com\/\S+/gi, '')
        .replace(/version=\d+/gi, '')
        .replace(/\s{2,}/g, ' ')
        .trim();

      if (cleanedValue !== value) changed = true;
      if (cleanedValue === '') continue;
      filtered.push({ name: opt.name, value: cleanedValue });
    }

    if (filtered.length !== before) changed = true;
    item.options = filtered;
  }

  return { order, changed, uploadCount };
}

// Converts a ShipStation weight object to ounces
function toOunces(w) {
  if (!w || w.value == null) return 0;
  const v = Number(w.value) || 0;
  switch ((w.units || 'ounces').toLowerCase()) {
    case 'pounds': return v * 16;
    case 'grams': return v / 28.3495;
    default: return v;
  }
}

// Sums item weights by product type. Only weight is touched:
// carrier, service, package and dimensions stay exactly as the automation rules set them.
// `matched` is the number of items that hit a WEIGHT_RULES entry; when it is 0 the
// caller leaves the order's weight alone.
function calculateWeight(order) {
  let totalOz = 0;
  let matched = 0;
  const breakdown = [];
  for (const item of order.items || []) {
    if (item.adjustment) continue; // discount / adjustment lines, not physical items
    const qty = Number(item.quantity) || 0;
    if (qty <= 0) continue;
    const text = [
      item.name,
      item.sku,
      ...(item.options || []).map((o) => `${o.name} ${o.value}`),
    ].join(' ');
    const rule = CONFIG.weightRules.find((r) => r.re.test(text));
    const oz = rule ? rule.oz : CONFIG.defaultItemOz;
    if (rule) matched++;
    totalOz += oz * qty;
    breakdown.push(`${qty}x${oz}oz${rule ? ` (${rule.label})` : ''}`);
  }
  return { totalOz, matched, breakdown: breakdown.join(' + ') };
}

// ============== UTIL ==============

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function daysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().slice(0, 10);
}

function timeRemaining() {
  return CONFIG.maxRuntimeMs - (Date.now() - startTime);
}

// ============== MAIN ==============

async function main() {
  log('=================================');
  log(`ShipStation Cleaner starting (mode: ${CONFIG.mode})`);
  if (CONFIG.dryRun) log('*** DRY_RUN: nothing will be written to ShipStation ***');
  log('=================================');

  log('[1/3] Fetching Etsy store IDs...');
  const etsyStoreIds = await resolveEtsyStoreIds();
  log(`  -> Found ${etsyStoreIds.length} Etsy stores`);

  if (etsyStoreIds.length === 0) {
    log('!! No Etsy stores found, exiting');
    return;
  }

  log(`[2/3] Resolving tag '${CONFIG.cleanedTagName}'...`);
  const cleanedTagId = await ensureTag(CONFIG.cleanedTagName);
  log(`  -> Tag ID: ${cleanedTagId}`);

  let weightTagId = null;
  if (CONFIG.weightEnabled) {
    weightTagId = await ensureTag(CONFIG.weightTagName);
    log(`  -> Weight tag '${CONFIG.weightTagName}' ID: ${weightTagId}`);
    log(`  -> Weight ${CONFIG.dryRun ? 'DRY RUN (global DRY_RUN)' : CONFIG.weightDryRun ? 'DRY RUN (no writes)' : 'LIVE'}, default ${CONFIG.defaultItemOz}oz, rules: ` +
      CONFIG.weightRules.map((r) => `${r.label}=${r.oz}oz`).join(', '));
    log(`  -> Overweight First Class (> ${CONFIG.firstClassMaxOz}oz) -> ` +
      (CONFIG.overweightService ? `${CONFIG.overweightService.carrierCode}/${CONFIG.overweightService.serviceCode}` : 'off (WARN only)'));
  }

  log('[3/3] Scanning orders...');
  const fromDate = daysAgo(CONFIG.backfillDays);
  log(`  Date filter: modifyDate >= ${fromDate}`);

  let totalProcessed = 0;
  let totalUpdated = 0;
  let totalSkipped = 0;
  let totalErrors = 0;
  let totalNonEtsy = 0;
  let timedOut = false;

  const etsyStores = new Set(etsyStoreIds);

  statusLoop: for (const status of CONFIG.orderStatuses) {
    let statusProcessed = 0;
    let statusUpdated = 0;
    let page = 1;

    while (true) {
      if (timeRemaining() < 5000) {
        log(`!! Out of time while scanning ${status}`);
        timedOut = true;
        break statusLoop;
      }

      const allOrders = await listOrders({
        status,
        page,
        pageSize: 100,
        modifyDateStart: fromDate,
      });

      if (allOrders.length === 0) break;

      const orders = allOrders.filter((o) => etsyStores.has(o.advancedOptions?.storeId));
      totalNonEtsy += allOrders.length - orders.length;
      log(`[${status}] page ${page}: ${allOrders.length} orders, ${orders.length} from Etsy stores`);

      for (const order of orders) {
        if (timeRemaining() < 5000) {
          log(`!! Out of time while scanning ${status}`);
          timedOut = true;
          break statusLoop;
        }
        totalProcessed++;
        statusProcessed++;

        const tags = order.tagIds || [];
        const needsClean = !tags.includes(cleanedTagId);
        let needsWeight = CONFIG.weightEnabled && !tags.includes(weightTagId);

        // Calculate weight before cleaning (cleaning strips some options).
        // Orders without any rule-matching item (no sweatshirt) are left exactly as they are.
        let weightChange = null;
        let finalOz = toOunces(order.weight); // weight the order will have after this run
        if (needsWeight) {
          const { totalOz, matched, breakdown } = calculateWeight(order);
          if (matched === 0) {
            needsWeight = false; // nothing to do, and no tag so a future rule can still apply
          } else {
            if (totalOz > 0 && Math.abs(totalOz - finalOz) > 0.01) {
              weightChange = { from: finalOz, to: totalOz, breakdown };
            }
            finalOz = totalOz;
          }
        }

        // First Class cannot carry > 15.99oz (no rate at all), so move such orders to the
        // configured service. Checked on every order, tagged or not, so a heavy order that
        // ends up on First Class later is fixed too. Package and dimensions are untouched.
        let serviceChange = null;
        if (CONFIG.weightEnabled && finalOz > CONFIG.firstClassMaxOz &&
            (order.serviceCode || '').toLowerCase().includes('first_class')) {
          if (CONFIG.overweightService) {
            serviceChange = CONFIG.overweightService;
          } else {
            log(`    ! WARN ${order.orderNumber}: ${finalOz}oz on First Class (${order.serviceCode}), check service`);
          }
        }

        if (!needsClean && !needsWeight && !serviceChange) {
          totalSkipped++;
          continue;
        }

        const result = needsClean
          ? cleanItemOptions(order)
          : { order, changed: false, uploadCount: 0 };

        let writeWeight = false;
        if (weightChange) {
          log(`    ${CONFIG.weightDryRun ? '~ [dry-run]' : '~'} ${order.orderNumber} weight ` +
            `${weightChange.from}oz -> ${weightChange.to}oz (${weightChange.breakdown})`);
          if (!CONFIG.weightDryRun) {
            result.order.weight = { value: weightChange.to, units: 'ounces' };
            writeWeight = true;
          }
        }

        let writeService = false;
        if (serviceChange) {
          log(`    ${CONFIG.weightDryRun ? '~ [dry-run]' : '~'} ${order.orderNumber} service ` +
            `${order.carrierCode}/${order.serviceCode} -> ${serviceChange.carrierCode}/${serviceChange.serviceCode} ` +
            `(${finalOz}oz over First Class limit)`);
          if (!CONFIG.weightDryRun) {
            result.order.carrierCode = serviceChange.carrierCode;
            result.order.serviceCode = serviceChange.serviceCode;
            writeService = true;
          }
        }

        // Tags to add. In dry-run the weight tag is not added, so the order is re-checked live later.
        const addTags = [];
        if (needsClean) addTags.push(cleanedTagId);
        if (needsWeight && !CONFIG.weightDryRun) addTags.push(weightTagId);

        if (!result.changed && !writeWeight && !writeService) {
          for (const t of addTags) {
            try {
              await tagOrder(order.orderId, t);
              await sleep(1600);
            } catch (e) {
              log(`    ! tag error ${order.orderNumber}: ${e.message}`);
            }
          }
          totalSkipped++;
          continue;
        }

        // Record how many design files were uploaded, so staff can tell from
        // the packing slip without opening Etsy (Pictures/URLs get stripped above).
        if (result.uploadCount > 0) {
          const noteLine = `Uploaded file quantity: ${result.uploadCount}`;
          const existingNote = (result.order.internalNotes || '').trim();
          if (!/Uploaded file quantity:/i.test(existingNote)) {
            result.order.internalNotes = existingNote
              ? `${existingNote}\n${noteLine}`
              : noteLine;
          }
        }

        result.order.tagIds = [...new Set([...tags, ...addTags])];

        try {
          await updateOrder(result.order);
          totalUpdated++;
          statusUpdated++;
          log(`    + ${order.orderNumber}`);
        } catch (e) {
          totalErrors++;
          log(`    ! ERROR ${order.orderNumber}: ${e.message}`);
        }

        await sleep(1600); // Rate limit protection (40 req/min)
      }

      if (allOrders.length < 100) break;
      page++;
    }

    if (statusProcessed > 0) {
      log(`  [${status}] summary: ${statusProcessed} scanned, ${statusUpdated} cleaned`);
    }
  }

  log('---------------------------------');
  log(`DONE (${elapsed()} seconds)`);
  log(`  Scanned    : ${totalProcessed}`);
  log(`  Cleaned    : ${totalUpdated}`);
  log(`  Skipped    : ${totalSkipped}`);
  log(`  Non-Etsy   : ${totalNonEtsy} (ignored)`);
  log(`  Errors     : ${totalErrors}`);
  log(`  Timed out  : ${timedOut ? 'YES (next run will continue)' : 'no'}`);
  log('---------------------------------');
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('FATAL:', err.message, err.stack);
    process.exit(1);
  });
