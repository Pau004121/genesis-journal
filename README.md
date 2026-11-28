# Genesis Journal

A simple XAUUSD journal: choose a date, enter your actual profit or loss, and attach chart screenshots.

**Live site:** https://genesis-journal-pau.vercel.app

## Use the journal

1. Sign up with a username and password, then save your recovery code.
2. Create a journal account with a name and starting balance.
3. Choose the trade's calendar date, Long or Short, and its trading session. Enter a signed dollar result, such as `+100`, `-89`, or `0`.
4. Optionally attach up to four PNG, JPEG, or WebP images, up to 5 MB each.
5. Save. The balance, monthly calendar, and profit/loss statistics update automatically.

New manual entries always use XAUUSD. Long/Short and the session are labels you choose; changing them does not change your profit or loss. Sessions are Asia, London, New York, London/New York overlap, Other, or Not set. There are no risk, trade status, entry-time, Fib, planned R:R, or setup-tag fields in the simple entry form. Enter your actual net result after fees; the journal does not deduct costs again. A starting balance of $1,000 becomes $1,100 after `+100`, then $1,011 after `-89`. Money settles to cents.

Images appear directly with trade results. Click one to see it larger. Images remain private unless you explicitly share them with a public journal. Stored captions and annotations remain visible with their original image permissions.

## Calendar and results

The selected month shows realized profit and loss on each result date. A positive recorded result counts as a win, a negative result as a loss, and zero as breakeven. Records without a result are excluded from these statistics. Bookmarks are private and can show saved results across all dates.

Existing trades and images stay saved. Historical instruments, partial-close dates, and other metadata are retained internally. Opening an older trade and saving its unchanged date and amount preserves its historical accounting. Changing the date or total replaces that trade's result with the single amount and date you enter. Earlier dates may recalculate later historical percentage-based entries; actual dollar results remain fixed.

## Accounts and reports

Keep independent demo, backtest, or broker journals under one login. Each has its own balance, trades, images, funding, public handle, and visibility. An account type is only a journal label; it does not connect to a broker.

Download a monthly PDF with basic profit/loss statistics, calendar, trading equity, and trade results. You can include selected screenshots. Reports are generated in the browser without a third-party PDF service. Deposits and withdrawals affect cash separately from trading profit.

## Sign-in and recovery

Use the same username and password on another device. No ChatGPT account or email is required. Sessions last seven days. Recover a forgotten password with your username and saved recovery code; recovery replaces the code and signs out prior sessions. There is no reset without the recovery code. Account security lets you change your password or replace the code after verifying your password.

Public profiles are read-only to other people. Notes, reviews, bookmarks, and private images stay private. The database and image store save journal records across devices; browser storage contains display preferences only.

## Resetting

Reset form clears only unsaved changes. Reset journal requires typing `RESET` and clears only the selected account's trades, images, and cash flows. It preserves the account, login, and starting balance.

## Source and hosting

The browser interface is HTML, CSS, and JavaScript in `public/`. A Cloudflare-compatible JavaScript Worker serves it and provides the authenticated API. SQLite-compatible D1 stores profiles and trades; R2 stores chart images behind access checks. This backend provides cross-device saving and server-enforced ownership.

GitHub hosts the source code. The Vercel deployment uses a fixed external rewrite to the Worker for every app path. This is a reverse proxy, so the browser keeps its Vercel address; there is no iframe or app redirect. No Vercel Function or second database is needed. `docs/index.html` is an optional GitHub Pages entry and is not the app backend.

Older backend homepage links redirect to the Vercel app. Its proxy fetches `/index.html` directly, so the canonical homepage does not loop through that redirect. API and image paths remain available to the proxy.

The backend's `PUBLIC_ORIGIN` is configured as `https://genesis-journal-pau.vercel.app`. A deployment at another address must configure its own exact HTTPS origin, with no path or trailing slash. Preview URLs are not implicitly trusted. Keep the backend deployment public so the reverse proxy can reach its password-based API.

`vercel-public/` is intentionally empty: Vercel checks static files before external rewrites, so deploying the source `public/` directory would bypass the backend's bundled interface. The Vercel deployment skips dependency installation and builds; its routing configuration is all it needs. See [Vercel's external rewrite documentation](https://vercel.com/docs/routing/rewrites).

## Local development

Requires Node.js 22.13 or newer (Node 24 recommended) and pnpm 11.25.0.

```sh
pnpm install
pnpm build
pnpm dev
```

Open http://127.0.0.1:8878. Preview is anonymous by default; create a local username/password account to test saving. Local test records, credentials, and images stay under ignored `.local/`. The development server binds to loopback and is excluded from the production Worker.

```sh
pnpm test
pnpm build
pnpm validate
```

Production identity comes only from a verified server-side password session. Forwarded account or hosting-platform identity headers cannot sign in or grant ownership. Every profile, trade, and private image mutation is scoped to the authenticated owner on the server. The API rejects stale revisions, cross-origin writes, invalid uploads, and changes to other users' records.

## Files

- `public/index.html`, `styles.css`, `app.js`: the interface.
- `worker/api.js`: profiles, owner-only mutations, and gated image storage.
- `worker/auth.js`: password hashing, session cookies, rate limits, and one-use recovery.
- `worker/domain.js`: decimal accounting, chronological replay, and statistics.
- `worker/backtest.js`: research strategies, sample prices, and CSV parsing.
- `worker/csv-import.js`: bounded trade-result CSV parsing and column mapping.
- `worker/cash-flows.js`: owner-only deposits, withdrawals, and funding CSV.
- `worker/analytics.js`: session, instrument, and setup comparisons.
- `drizzle/`: schema-only database migrations.
- `scripts/build.mjs`: bundles HTML assets and Worker for hosting.
- `scripts/dev.mjs`: loopback-only development server.
- `tests/`: accounting, authorization, privacy, concurrency, upload, and execution checks.

The example journal and generated prices are illustrative synthetic data. This app records research and demo outcomes; it does not connect to a broker.
