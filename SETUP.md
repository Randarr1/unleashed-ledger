# Unleashed Show Ledger: setup

## Your live setup (done December 2026)

- **The app:** https://randarr1.github.io/unleashed-ledger/
- **Hosting:** GitHub Pages, from the repository `Randarr1/unleashed-ledger` (branch `main`)
- **Sync database:** Supabase project `unleashed-ledger`, organization "Unleashed Sports Cards", Free plan, East US (Ohio). `setup.sql` has been run.
- **Built in:** the project URL and publishable key are in `js/config.js`, so partners only need the shop's join code.

What's left is on the phones: install the app (step 2 below), then on **your** phone choose **Menu → Sync between phones → Set up sync for the shop → Create shop ledger** (step 3b), and add your partners (step 3c).

The rest of this guide explains how everything was set up, in case you ever need to redo it.

---

You do these steps once. After that, partners only open the app and log deals.

1. Put the app online (about 5 minutes)
2. Install it on each phone
3. Turn on live sync between phones (about 10 minutes)
4. Enter the shop's starting money
5. At every show

---

## 1. Put the app online

A phone can only install the app and run it offline from an **HTTPS** web address. Free static hosting gives you one. The app is plain files, with no server code and no build step.

**Netlify (easiest)**

1. Sign up for a free account at **https://app.netlify.com** and sign in. Do this **before** you upload: sites dropped without an account are temporary and password-protected.
2. Go to **https://app.netlify.com/drop** and drag the whole `show-ledger` folder onto the page.
3. You get an address like `https://something-random.netlify.app`. Optional: rename it under **Site configuration → Change site name**, e.g. `unleashed-ledger.netlify.app`.

**Other free hosts**

- **GitHub Pages:** push the folder to a repository and turn on Pages.
- **Cloudflare Pages:** upload the folder.

Both work the same way.

> The `tools/` and `supabase/` folders are only for setup and testing. Uploading them does no harm. They contain no passwords or keys.

## 2. Install it on each phone

Open the address once while you have signal. Then:

- **iPhone (Safari):** tap **Share → Add to Home Screen → Add**.
- **Android (Chrome):** tap **⋮ → Add to Home screen** (or **Install app**), then **Install**.

From then on, open it from the Home Screen icon. It loads and saves with no signal at all.

**iPhone: install before you log deals.** Safari can clear website data, and the Home Screen app keeps its own separate records. The app shows a reminder in Safari.

## 3. Turn on live sync

Sync lets every partner's phone see the same shows, inventory and cash. Every phone still works offline and catches up when it has signal.

**a. Create the free sync database (once).** Follow **[supabase/README-sync-setup.md](supabase/README-sync-setup.md)**. It covers creating the Supabase project, running `supabase/setup.sql`, and copying two values: the **Project URL** and the **publishable key**.

**b. Create the shop ledger, on your phone only.**

1. In the app, open **Menu → Sync between phones → Set up sync for the shop**.
2. Paste the Project URL and the publishable key. Tap **Test connection**, then **Create shop ledger**.
3. Anything already on your phone becomes the start of the shared ledger.
4. The app shows a **join code** and a **Share link** button. Save the join code somewhere safe, such as a password manager. Anyone with the code can see and change the shop's records.

**c. Add each partner's phone.**

1. On your phone, open **Menu → Sync between phones** and tap **Share link**. Text the link to the partner directly, or AirDrop it.
2. The partner installs the app first (step 2).
3. They press and hold the link in their messages and tap **Copy**.
4. They open the **installed** app and tap **Join your shop's synced ledger**. If the app is already set up, that option is under **Menu → Sync between phones → Join the shop's ledger**.
5. They paste the link into the **Join code** box. The code and server settings fill in by themselves. Tap **Join**, and the shop's records download.
6. They tap **Who's using this phone?** and pick their name, or add it.

Why copy and paste on iPhone: tapping a link opens Safari, not the installed app, and Safari keeps separate records. On Android, tapping the link usually opens the installed app directly.

**Optional:** to pre-fill the URL and key on every phone, put them in `js/config.js` (`SYNC_DEFAULTS`). Then bump the version (see "Updating the app" below) and upload again. Partners then only need the join code.

**Same card sold on two phones while offline?** The first sale to sync counts. The other phone shows **"1 entry didn't apply"** and explains what was set aside. Nothing is ever double-counted.

## 4. Enter the shop's starting money (once)

The **Money** tab keeps a running total from show to show: shop **cash + bank & apps + inventory at cost**. To start it correctly:

1. **Money → Add money → Cash:** all the shop's cash, including what's at the shop and what you'll bring to shows. Example: $10,000.
2. **Money → Add money → Bank & apps:** what's in the shop's bank, Venmo or PayPal, if you track it.
3. **Cards you already own:** log them with **Buy** and choose **Already owned**. They count as inventory at what you paid, without taking cash out.

If you forget step 1, the app notices when a drawer holds more cash than the shop has on record. It offers an **Add starting cash** button with the amount filled in.

## 5. At every show

1. **+ Show:** name, date, and **cash brought**. One show might be $10,000, the next $4,000. Each show has its own drawer, so they never mix. Bringing cash only moves the shop's cash into the drawer. It doesn't change the shop's total.
2. **Buy / Sell / Trade:** pick who did it and how it was paid (cash or digital). Every card shows who bought it and who sold it.
   - **Trade:** pick the cards going out, add the cards coming in, and set the agreed values. The app works out the cash difference. Cards you receive start at their trade value.
3. **+ Expense:** table fees, food, and anything else paid from the drawer.
4. **At the end:** **Count the drawer** and type what's actually there. The app shows **over** or **short**, and the shop's cash is adjusted to match reality.
   - If deals are logged after you counted, the drawer says so. Tap **Count again** to recount.

**Other money moves** live in the **Money** tab:

- **Take out:** a partner takes money home.
- **Move:** cash deposited to the bank, or the reverse.
- **Expense:** costs not tied to a show.

**Exports and backups**

- **Menu → Export cards CSV / Export money CSV** gives you spreadsheets.
- **Menu → Download backup** saves one file with everything, photos included. Do it now and then, even with sync on.

## Updating the app

After changing any file:

1. Bump `VERSION` at the top of `sw.js`, for example `show-ledger-v6` → `show-ledger-v7`.
2. Upload the folder again. On Netlify: open your site → **Deploys** → drag the folder onto the page.

Phones download the update in the background and show **"App updated — Reload"**. The app never reloads itself in the middle of a deal.

## Testing on this computer

```
python serve.py
```

- **The app:** http://localhost:8742
- **The tests:** http://localhost:8742/tests.html. They use a separate test database.
- **Sync without a real Supabase project:** run `tools/mock_supabase.py`, a local stand-in that runs the real `setup.sql`. In the app, use the URL `http://127.0.0.1:8743` and any key.
