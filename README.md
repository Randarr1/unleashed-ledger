# Unleashed Show Ledger

A mobile-first app for **Unleashed Sports Cards** (Shamokin Dam, PA) to log card buys, sells and trades at shows, one-handed. It also tracks the cash drawer at each show and the shop's money from show to show.

It's a static web app (PWA): plain HTML/CSS/JS with no build step.

- **Phones:** installs on iPhone and Android from a link.
- **Offline:** works with no signal.
- **Sync (optional):** keeps every partner's phone in step through the shop's own free Supabase project.

**To set it up, read [SETUP.md](SETUP.md).** It covers hosting, installing on phones, turning on sync, and the first money entries.

## What it does

- **Shows:** each show has its own cash drawer. You enter cash brought, the app tracks expected cash, and you count at the end to get over/short. A $10,000 show and a $4,000 show never mix.
- **Buy / Sell / Trade:** every deal records which partner did it and whether it was paid in cash or digital.
  - **Trades** use agreed values. Cards you get start at their trade value. Profit on cards you give counts once.
- **Money tab:**
  - **Shop total:** cash + bank & apps + inventory at cost.
  - **Show by show:** the shop's position after each show.
  - **By partner** totals and a **money log**: added, taken out, expenses, moves.
  - **Books balance:** a check line proving the numbers add up.
- **Partners:** each phone is marked with who's using it, and the inventory can be filtered by partner.
- **Sync:** each phone keeps working offline and syncs when it has signal. If the same card is sold on two phones while offline, the first sale to sync counts. The other shows up under **Sync issues** with a plain explanation. Nothing is double-counted.
- **Safeguards:**
  - The app offers **Add starting cash** when a drawer holds more cash than the shop has on record.
  - It warns when cash entries were logged after a drawer count.
  - A double tap never saves a deal twice.
- **Exports:** cards CSV, money CSV, and a full backup file with photos.

## How the numbers work

- Money is stored as whole cents, so there's no rounding drift.
- Every change is saved as an entry that is never edited (an event). All totals are recalculated from those entries (`js/events.js`, `js/ledger.js`), so a correction updates every show and every total at once.
- **Shop total** = cash + bank & apps + inventory at cost. It always equals: money added − taken out − expenses + realized profit + cards already owned + cash over/short. The Money tab shows this check.
- **Cash brought** to a show only sets that show's expected drawer. It moves shop cash into the drawer and doesn't change the shop total.
- **Realized profit** = sale price − purchase cost − fees − shipping. Estimated comp is shown as an estimate only and never counts toward profit.

## Run it on this PC

```
python serve.py
```

- **The app:** http://localhost:8742
- **The tests:** http://localhost:8742/tests.html. They use a separate test database.
- **Sync without a real Supabase project:** `tools/mock_supabase.py` runs the real `supabase/setup.sql` on a local Postgres, at http://127.0.0.1:8743.

**Updating:** after you change any file, bump `VERSION` in `sw.js` (for example `show-ledger-v6` → `show-ledger-v7`) and upload again. Phones download the new version in the background and show "App updated — Reload". The app never reloads itself in the middle of a deal.

## Files

| File | What it does |
|---|---|
| `index.html`, `css/app.css` | App shell and the Unleashed theme |
| `js/config.js` | Shop name and place; optional built-in sync URL and key |
| `js/app.js` | Shows, Inventory and Money screens, navigation, banners |
| `js/sheets.js` | Buy, Sell, card page, Correct, menu, CSV, image finder |
| `js/sheets-more.js` | Trade, money entries, cash drawer, partners, sync, sync issues |
| `js/components.js` | Shared pickers (partner, payment) |
| `js/events.js` | Validates and replays every ledger event |
| `js/ledger.js` | All totals: profit, drawers, running totals, CSV |
| `js/store.js` | App state and actions |
| `js/db.js` | IndexedDB storage (real, demo and test databases are separate) |
| `js/sync.js` | Syncing with Supabase |
| `js/money.js` | Parsing and formatting money in cents |
| `js/images.js` | Photo resizing, image lookup |
| `js/demo.js` | Sample data for the demo ledger |
| `sw.js` | Offline cache |
| `supabase/setup.sql` | One-time database setup for sync |
| `supabase/README-sync-setup.md` | Step-by-step Supabase guide |
| `tools/` | Mock sync server and its tests |
| `tests.html` | Ledger and storage tests |
