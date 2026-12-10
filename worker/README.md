# Podcast backend (notifications + listening stats)

A tiny free Cloudflare Worker. It does two jobs:

1. **New episode notifications.** Listeners tap the bell on your site to turn them on, and tap it again to turn them off. When you publish a new episode, every subscriber gets one notification.
2. **Listening stats** for the **Stats** tab in your `manager.html`: plays, listeners, time listened, completion, where people drop off, countries, devices.

Until you finish this setup the site works exactly as before: the bell is hidden and nothing is collected.

You do this once. It takes about 15 minutes and costs nothing on Cloudflare's free plan.

## Setup

You need a free [Cloudflare account](https://dash.cloudflare.com/sign-up) and Node.js on your Mac (`brew install node`, or download it from nodejs.org). Run these in Terminal, inside the `worker` folder of this repo.

1. **Log in:** `npx wrangler login`
2. **Create the database:** `npx wrangler d1 create podcast-stats`
   Copy the `database_id` it prints into `wrangler.toml` (replace `PASTE-THE-ID-FROM-wrangler-d1-create`).
3. **Create the tables:** `npx wrangler d1 execute podcast-stats --remote --file=schema.sql`
4. **Make the notification keys:** `node generate-vapid.mjs`
   It prints a **public** key (keep it, it goes in the manager) and a **private** key (a line of JSON, a secret).
5. **Store three secrets** (each command asks you to paste the value):
   - `npx wrangler secret put VAPID_PRIVATE_JWK` : paste the private key line from step 4.
   - `npx wrangler secret put ADMIN_TOKEN` : make up a long random password. This unlocks your stats in the manager.
   - `npx wrangler secret put NOTIFY_TOKEN` : make up a different long random password. GitHub uses it to trigger notifications.
6. **Deploy:** `npx wrangler deploy`
   It prints your backend address, like `https://podcast-backend.yourname.workers.dev`.
7. **Tell GitHub** (repo > Settings > Secrets and variables > Actions > New repository secret):
   - `NOTIFY_URL` : the address from step 6.
   - `NOTIFY_TOKEN` : the same value you gave the Worker in step 5.
8. **Tell the site** (in `manager.html`): open **Stats > Connection**, enter the backend address and the **public** key from step 4, tick "Collect anonymous listening stats", then export or publish the site as you normally do. That puts the address and public key in `site.json`.
9. **See your stats:** in the same Connection screen enter your `ADMIN_TOKEN` and press **Save and load stats**.

## How notifications work

- After each deploy of the site, the `Notify listeners of new episodes` GitHub workflow sends the episode list to the backend. The backend remembers which episodes it has already announced, so **only a genuinely new episode** sends notifications, and re-deploying never sends twice.
- The first time it ever runs it just records your existing episodes and tells nobody. **Finish setup before you publish the episode you want announced**, or use the workflow's **Run workflow > force** option to send a notification right away.
- Episodes dated more than 14 days ago that are added later are recorded but not announced.
- On **iPhone and iPad**, notifications only work after the person adds the site to their Home Screen and opens it from there (an Apple rule). The site tells them this when they tap the bell.
- Turning notifications off: the listener taps the bell again. The browser subscription is deleted and the backend marks them inactive. Phones that uninstall the site or revoke permission are cleaned up automatically the next time a notification is sent.

## Privacy

Stats use a random anonymous ID made in the listener's browser. No IP address and no browser string is stored, only a country (from Cloudflare), the operating system, and the browser name. Nothing is sent if the listener's browser has Do Not Track or Global Privacy Control switched on. To stop collecting stats completely, untick the box in **Stats > Connection** and publish.

## Files

- `src/index.js` : the Worker.
- `schema.sql` : the database tables.
- `wrangler.toml` : Worker settings (edit the `database_id`).
- `generate-vapid.mjs` : makes the notification keys. The private key is never stored in the repo.
