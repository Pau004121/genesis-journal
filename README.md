# Genesis Journal

A shared HTML trading journal with a dark green dashboard, monthly calendar, risk-based balances, public profiles, and chart screenshots.

**Live site:** https://genesis-journal-pau.vercel.app

The app, API requests, and images stay on this address while the existing database and image storage remain on the backend.

## Use the journal

1. Open the app and create an account with a username and a 15–128 character password. No email or external sign-in is required. Save the recovery code shown after account creation; it is displayed only once.
2. Create a profile, choose a starting balance, and choose whether your profile should be public.
3. Add a trade with its date, time, trading session, instrument, direction, chosen risk amount in dollars, planned risk/reward, and win/loss/breakeven result.
4. Optionally attach up to four PNG, JPEG, or WebP screenshots, up to 5 MB each. Images are private unless you select **Show new images on my public profile**. Notes always remain private.
5. Explore your calendar, R-multiples, win rate, profit factor, drawdown, and detailed trade ledger. Community profiles are read-only to everyone except their owner.

Trades and images are saved to a hosted database and private object storage. They are available on another device after signing in. Browser storage holds only display preferences. Existing local Python data is not published or imported automatically.

## Sign-in and account recovery

Use the same username and password on another device. The browser's sign-in session expires after seven days. Sign out on shared computers.

If you forget your password, recover the account with your username, saved recovery code, and a new password. Recovery replaces the old code and ends all password sign-in sessions. Save the replacement code, then sign in again. There is no email reset or recovery without a valid code for a username-only account.

Username/password is the only sign-in method. Public journals remain readable without an account.

Account security lets you change your password or generate a replacement recovery code after confirming your current password. Changing a password signs out other password sessions; replacing the recovery code immediately disables the previous code. Your login username and public profile handle are separate.

## Date, time, and trading sessions

The header shows your current local date, 24-hour time, and an indicative FX session clock. City time zones handle daylight saving automatically. Session windows follow Tokyo 09:00–18:00 and London/New York 08:00–17:00 local weekdays, with the FX week gated at 17:00 New York on Friday/Sunday. These are conventional session windows, not a broker or holiday calendar; see the [OANDA session reference](https://www.oanda.com/us-en/skills-and-insights/education/trading-asset-classes/forex/when-is-the-best-time-for-forex-trading/).

For each journal entry, choose Asia, London, New York, overlap, Other, or Not set. The trade date and time remain exactly as entered; sessions are your selected labels. The journal displays the full date, time, and session and can filter by session. Existing entries remain Not set until edited. CSV exports include the saved session.

## Balance and risk

Choose the dollar amount you want to risk on each trade. There is no profile default and no 10% limit for manual entries. You can risk any positive amount that fits the balance before that trade, including the full balance. Risking $300 at 1:2 earns $600 for a win, loses $300 for a loss, or records zero profit for breakeven. The next trade uses the separate amount you choose. Money settles to cents with decimal half-up rounding.

Changing the starting balance, backdating a trade, editing an outcome, or deleting a trade replays balances in chronological order. Same-time trades use creation order. Chosen dollar risks stay fixed instead of resizing with the account. If a change would leave another trade's chosen risk larger than its available balance, the change is rejected and the saved journal stays intact.

Historical percentage-based entries keep their original calculations. Opening one in the edit form shows its current dollar risk; saving that form converts the entry to the chosen fixed amount. The profile no longer has a default risk setting.

Backtest studio supports SMA crossover and RSI mean reversion on clearly labelled synthetic samples or an OHLC CSV. Its strategy risk-percentage setting is separate from manual journal entries. Signals use completed candles and fill at the following open. Stops take priority when a bar touches both stop and target. Backtests are research results and do not modify your personal journal.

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
- `drizzle/`: schema-only database migrations.
- `scripts/build.mjs`: bundles HTML assets and Worker for hosting.
- `scripts/dev.mjs`: loopback-only development server.
- `tests/`: accounting, authorization, privacy, concurrency, upload, and execution checks.

The example journal and generated prices are illustrative synthetic data. This app records research and demo outcomes; it does not connect to a broker.
