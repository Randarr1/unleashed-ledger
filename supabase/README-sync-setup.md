# Turning on live sync for Show Ledger

Live sync lets every phone in the shop see everyone else's buys and sells. Each phone still works with no signal. When it gets a connection, it sends its new records to a small online database and picks up everyone else's.

The database runs on **Supabase**, which has a free plan. Setup takes about 10 minutes and you only do it once.

---

## 1. Create a free Supabase account

1. Go to **https://supabase.com** and click **Start your project**.
2. Sign up with your email address (or a GitHub account if you have one) and confirm the email.
3. If it asks you to create an **organization**, give it your shop's name and pick the **Free** plan.

## 2. Create the project

1. Click **New project**.
2. Fill in the form:
   - **Name:** `show-ledger` (any name works).
   - **Database password:** click **Generate a password**, then **copy it and save it** in your password manager or somewhere safe. The app doesn't need it, but you'd need it if you ever move the data. Don't send it to anyone.
   - **Region:** pick the one **closest to your shop**. For example, East Coast US: *East US (North Virginia)*. West Coast US: *West US (Oregon)*. A closer region means faster syncing.
   - If you see **Enable Data API**, leave it **on**. The app needs it.
   - If you see **Automatically expose new tables**, you can leave it either way. The setup script locks the tables itself.
3. Click **Create new project** and wait a minute or two until the dashboard is ready.

## 3. Run the setup script

1. In the left-hand menu, click **SQL Editor**.
2. Click **+ New query** to get an empty editor.
3. Open the file **`supabase/setup.sql`** from the Show Ledger folder in Notepad. Select everything (Ctrl+A), copy it (Ctrl+C), and paste it into the editor (Ctrl+V).
4. Click **Run** (bottom right), or press Ctrl+Enter.
5. You should see **"Success. No rows returned"**.
   - If Supabase warns that the query has *destructive operations*, click to run it anyway. The warning is about the lines that **remove** public access to the tables. No data is deleted.
   - Running the script again later is harmless. It never erases records.

**About the Security Advisor:** Supabase may show a few warnings under *Advisors → Security Advisor*:
- *RLS enabled, no policy* on `ledgers`, `events` and `images`
- *anon/authenticated can execute a SECURITY DEFINER function* for the `sl_…` functions

Both are expected. The tables are deliberately closed to the outside, and the app gets in only through those 7 functions. Each function checks your shop's join code before doing anything.

## 4. Copy the two values the app needs

Click the **Connect** button at the top of the project page. You can also find both values under **Project Settings → API Keys** and **Project Settings → Data API** (some layouts put the second one under *Integrations → Data API*).

You need:

| What | Looks like | Safe to put in the app? |
|---|---|---|
| **Project URL** | `https://abcdefghijklmnopqrst.supabase.co` | Yes |
| **Publishable key** | `sb_publishable_…` | Yes. It's designed to be public. |

If your project only shows an older **anon** key (a long string starting with `eyJ`), that works too. Supabase is retiring those keys, so use the publishable key if you have one.

**Never** put these in the app or send them to anyone:
- the **secret** key (`sb_secret_…`, or the older `service_role` key)
- the **database password**

## 5. Give the app the URL and key

Send the **Project URL** and **Publishable key** to whoever maintains the app, or paste them into the app's sync settings. They're the same for every phone in the shop.

Then, on **one** phone, create the shop ledger in the app. The app makes a long **join code**. Every other phone joins with that same code.

### The join code is the password to your shop's data

- Anyone who has the join code (plus the public URL and key) can read and add to your shop's records. Share it only with people who work for you, and don't post it or text it to a group you don't control.
- Supabase never stores the code itself, only a scrambled fingerprint of it. **If you lose the code and every phone is reset, nobody can recover it.** Keep a copy somewhere safe, such as a password manager.
- **If the code leaks**, you can change it. In the SQL Editor, run this line, replacing the text in quotes with a new code at least 20 characters long. Then re-join every phone with the new code.

  ```sql
  update public.ledgers set secret_hash = encode(sha256(convert_to('PUT-THE-NEW-LONG-CODE-HERE', 'UTF8')), 'hex');
  ```

- A Supabase project holds **one** shop. Once the shop exists, nobody else can create another one in your project.

---

## Free plan: what to know

**Pausing after a quiet week.** Supabase pauses free projects that get very little activity for about **7 days**, for example over a slow month between shows. You get a warning email about a week before it happens.
- While the project is paused, phones keep working offline as usual. They just can't sync.
- To wake it up, sign in at supabase.com, open the project, and click **Resume project**. It takes a few minutes. All your data is still there.
- A paused project can be resumed for up to a year. Don't let it sit paused forever.
- Regular use of the app, even one sync a day, normally keeps it awake. To stop pausing altogether, upgrade to the paid **Pro** plan.

**Storage size.** The free plan includes **500 MB** of database per project.
- Buy/sell records are tiny. Hundreds of thousands fit easily.
- **Photos are what use up space.** Each synced card photo takes roughly 0.3–0.8 MB, so 500 MB holds on the order of **600–1,500 photos**.
- You can see how much space is used on the **Usage** page of your Supabase organization. If you get close, tell the app's maintainer, or upgrade the plan.
- If the database's disk fills up, Supabase switches it to read-only. Syncing stops until space is freed or the plan is upgraded. Your phones still keep everything locally.

**Backups.** Keep using **Menu → Download backup** in the app now and then. Don't count on the free plan for backups of the online copy.

---

## Quick checklist

- [ ] Supabase account created, Free plan
- [ ] Project created, database password saved somewhere safe
- [ ] `setup.sql` pasted into the SQL Editor and run: "Success. No rows returned"
- [ ] Project URL and publishable key given to the app / its maintainer
- [ ] Shop ledger created on one phone; join code saved somewhere safe
- [ ] Other phones joined with the join code
