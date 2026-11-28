# Genesis Journal

A shared HTML trading journal with a dark green dashboard, monthly calendar, risk-based balances, public profiles, and chart screenshots.

**Live site:** https://genesis-trade-journal-pau.icy-lamp-1597.chatgpt.site

## Use the journal

1. Open the live site and create an account with a username and a 15–128 character password. Email and ChatGPT are not required. Save the recovery code shown after account creation; it is displayed only once.
2. Create a profile, choose a starting balance, and set a default risk percentage. Choose whether your profile should be public.
3. Add a trade with its date, time, trading session, instrument, direction, risk percentage, planned risk/reward, and win/loss/breakeven result.
4. Optionally attach up to four PNG, JPEG, or WebP screenshots, up to 5 MB each. Images are private unless you select **Show new images on my public profile**. Notes always remain private.
5. Explore your calendar, R-multiples, win rate, profit factor, drawdown, and detailed trade ledger. Community profiles are read-only to everyone except their owner.

Trades and images are saved to a hosted database and private object storage. They are available on another device after signing in. Browser storage holds only display preferences. Existing local Python data is not published or imported automatically.

## Sign-in and account recovery

Use the same username and password on another device. The browser's sign-in session expires after seven days. Sign out on shared computers.

If you forget your password, recover the account with your username, saved recovery code, and a new password. Recovery replaces the old code and ends all password sign-in sessions. Save the replacement code, then sign in again. There is no email reset or recovery without a valid code for a username-only account.

ChatGPT sign-in remains optional. If you already have a journal through ChatGPT, first sign in with that same ChatGPT account, then add username/password credentials to keep the existing profile, trades, and images. Creating a separate account while signed out creates a separate journal.

Account security lets you change your password or generate a replacement recovery code after confirming your current password. Changing a password signs out other password sessions; replacing the recovery code immediately disables the previous code. Your login username and public profile handle are separate.

## Date, time, and trading sessions

The header shows your current local date, 24-hour time, and an indicative FX session clock. City time zones handle daylight saving automatically. Session windows follow Tokyo 09:00–18:00 and London/New York 08:00–17:00 local weekdays, with the FX week gated at 17:00 New York on Friday/Sunday. These are conventional session windows, not a broker or holiday calendar; see the [OANDA session reference](https://www.oanda.com/us-en/skills-and-insights/education/trading-asset-classes/forex/when-is-the-best-time-for-forex-trading/).

For each journal entry, choose Asia, London, New York, overlap, Other, or Not set. The trade date and time remain exactly as entered; sessions are your selected labels. The journal displays the full date, time, and session and can filter by session. Existing entries remain Not set until edited. CSV exports include the saved session.

## Balance and risk

Each trade risks its saved percentage of the balance immediately before it. A $10,000 balance at 1% risks $100. A 1:2 win earns $200, leaving $10,200; the next 1% trade risks $102. A loss loses one unit of risk; breakeven records zero profit. Amounts settle to cents with decimal half-up rounding.

Changing the starting balance, backdating a trade, editing an outcome, or deleting a trade replays later balances in chronological order. Same-time trades use creation order. Changing the default risk percentage affects new trades; existing trades retain their saved risk percentage, which you can edit individually.

Backtest studio supports SMA crossover and RSI mean reversion on clearly labelled synthetic samples or an OHLC CSV. Signals use completed candles and fill at the following open. Stops take priority when a bar touches both stop and target. Backtests are research results and do not modify your personal journal.

## Source and hosting

The browser interface is HTML, CSS, and JavaScript in `public/`. A Cloudflare-compatible JavaScript Worker serves it and provides the authenticated API. SQLite-compatible D1 stores profiles and trades; R2 stores chart images behind access checks. This backend provides cross-device saving and server-enforced ownership.

GitHub hosts the source code. [GitHub Pages serves static files](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages); the shared app uses the hosted Worker, database, and sign-in. `docs/index.html` is an optional GitHub Pages entry that opens the live app.

## Local development

Requires Node.js 22.13 or newer (Node 24 recommended) and pnpm 11.25.0.

```sh
pnpm install
pnpm build
pnpm dev
```

Open http://127.0.0.1:8878. Preview is anonymous by default. Local-only test identities are at `/__dev/login?actor=alice` and `/__dev/login?actor=bob`; `/__dev/logout` returns to anonymous browsing. These routes exist only in `scripts/dev.mjs`, bind to loopback, and are excluded from the production Worker. Local test records and images stay under ignored `.local/`.

```sh
pnpm test
pnpm build
pnpm validate
```

Production identity comes from a verified server-side password session, or the hosting platform's optional ChatGPT identity. Do not expose the secondary ChatGPT path through a deployment that accepts untrusted `oai-authenticated-user-id` headers. Every profile, trade, and private image mutation is scoped to the authenticated owner on the server. The API rejects stale revisions, cross-origin writes, invalid uploads, and changes to other users' records.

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
