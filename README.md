# Genesis Journal

A shared HTML trading journal with a dark green dashboard, actual-P&L balances, monthly calendar, dated partial closes, position statuses, setup analytics, private reviews, cash flows, public profiles, and chart screenshots.

**Live site:** https://genesis-journal-pau.vercel.app

The app, API requests, and images stay on this address while the existing database and image storage remain on the backend.

## Use the journal

1. Open the app and create an account with a username and a 15–128 character password. No email or external sign-in is required. Save the recovery code shown after account creation; it is displayed only once.
2. Create a profile, choose a starting balance, and choose whether your profile should be public.
3. Add a trade with its date, time, trading session, instrument, direction, and actual signed net profit or loss in dollars. For partial exits, give each close its own date, time, and result. Optionally record planned R:R, TP hits, and a Fib level or target note.
4. Optionally attach up to four PNG, JPEG, or WebP screenshots, up to 5 MB each. Images are private unless you select **Show new images on my public profile**. Notes always remain private.
5. Explore your calendar, R-multiples, win rate, profit factor, drawdown, and detailed trade ledger. Community profiles are read-only to everyone except their owner.

Trades and images are saved to a hosted database and private object storage. They are available on another device after signing in. Browser storage holds only display preferences. Existing local Python data is not published or imported automatically.

## Accounts, patterns, and reports

Use the account picker to keep separate demo, backtesting, and broker journals under one login. Each account has its own starting balance, trades, funding, screenshots, visibility, and public handle. Switching accounts changes the calendar, analytics, exports, and the destination for new entries. Existing journals remain intact as the first account; an account type is a journal label and does not connect to a broker.

Optionally record the actual **Entry date and time** on a trade. Analytics compares recorded entry weekdays and hours and groups fully closed trades by holding duration. Historical entries without a known entry time remain excluded, with coverage shown. The calendar still realizes profit on each partial close's date. Holding duration uses the complete parent's final close, even if only one month's portion is selected. Entry clocks stay as entered; timezone and daylight-saving conversions are not inferred.

Label screenshots **Before**, **TP hit**, **After**, or **Other**, add a caption, and place text markers on the chart. Editing labels and markers keeps the original image bytes. A screenshot's existing visibility controls its caption and annotations too, so check visibility before including personal details.

Bookmark useful trades and find them with the journal's bookmark filter. Bookmarks are private, including on public profiles, and never change trade results.

Download a **Monthly PDF report** for the selected account and month. The report contains monthly statistics, the realized-P&L calendar, trading-performance equity, and trade results. Deposits and withdrawals remain separate from trading P&L. Only include chart screenshots when you want them in the downloaded file. Reports are created in your browser without sending journal content to a third-party PDF service.

## Sign-in and account recovery

Use the same username and password on another device. The browser's sign-in session expires after seven days. Sign out on shared computers.

If you forget your password, recover the account with your username, saved recovery code, and a new password. Recovery replaces the old code and ends all password sign-in sessions. Save the replacement code, then sign in again. There is no email reset or recovery without a valid code for a username-only account.

Username/password is the only sign-in method. Public journals remain readable without an account.

Account security lets you change your password or generate a replacement recovery code after confirming your current password. Changing a password signs out other password sessions; replacing the recovery code immediately disables the previous code. Your login username and public profile handle are separate.

## Date, time, and trading sessions

The header shows your current local date, 24-hour time, and an indicative FX session clock. City time zones handle daylight saving automatically. Session windows follow Tokyo 09:00–18:00 and London/New York 08:00–17:00 local weekdays, with the FX week gated at 17:00 New York on Friday/Sunday. These are conventional session windows, not a broker or holiday calendar; see the [OANDA session reference](https://www.oanda.com/us-en/skills-and-insights/education/trading-asset-classes/forex/when-is-the-best-time-for-forex-trading/).

For each journal entry, choose Asia, London, New York, overlap, Other, or Not set. The trade date and time remain exactly as entered; sessions are your selected labels. The journal displays the full date, time, and session and can filter by session. Existing entries remain Not set until edited. CSV exports include the saved session.

## Balance and trade results

Enter the trade's actual net result: `+5.40` adds $5.40 to the balance, `-2.25` subtracts $2.25, and `0` records breakeven. For example, a $100 balance becomes $105.40 after a +$5.40 trade. Enter the amount after fees; the journal does not calculate or deduct them again. Win/loss/breakeven follows the settled amount automatically. Money settles to cents with decimal half-up rounding.

Choose **Partial closes** when a position closes in several parts. Record each portion's closing date, time, signed net result, and TP stage, up to 50 rows. TP 1 at +$5.40 and TP 2 at +$3.20 add to one trade with +$8.60 overall. Each amount appears on its actual close date in the calendar. Include any remaining loss under Other close / SL. Each row settles to cents before summing.

When closes span months, the monthly results include only that month's portions. A January 31 close of +$5.40 and a February 1 close of +$3.20 show +$5.40 in January and +$3.20 in February. The parent appears once in each active month and once per active day, while lifetime statistics count the whole trade once. Monthly win/loss follows the month's combined portion; the full trade result is shown separately.

Changing the starting balance, moving a close, editing a result, or deleting a trade replays balances in close-date order, including closes from other trades between two portions. Actual dollar results remain fixed when the starting balance changes. Actual losses may leave a negative balance, allowing the journal to record the result you enter. Equity and drawdown follow the recorded close times.

Actual P&L alone does not establish the original risk, so actual-P&L entries show risk and realized R as unavailable. Optional planned R:R is metadata and never changes the entered P&L. R statistics use only trades with a known R value and show their coverage.

TP statistics count every explicitly recorded numbered target once per parent trade in the selected period. A trade can therefore count under both TP 1 and TP 2; repeated closes at TP 1 still count as one TP 1 trade, while all their profits are added. Monthly target results use only closes in that month. Earlier stages are never assumed from a higher target. No TP counts a parent only when its recorded portion has an explicit No TP and no numbered target. Not recorded stays distinct from No TP.

The target breakdown shows partial P&L only when close amounts were recorded. A single total with a TP tag does not invent an allocation to that target. Other close / SL amounts can include a residual loss on a trade that also hit a TP. The optional Fib field is a text note, not an automatic price calculation.

Mark a position **Open**, **Partial**, or **Closed** and record the position percentage still remaining. A position with no realized result does not become a breakeven trade. Recorded partial profit or loss updates cash on its close dates; win/loss statistics use closed trades. The open-positions view keeps unfinished trades visible.

Add up to ten setup tags to a trade, then compare recorded results by setup, session, or instrument in **Analytics**. A trade may carry several setup tags, so setup totals can overlap. Private reviews record the entry reason, whether you followed the plan, mistakes, and lessons. Reviews and notes are visible only to you.

Historical entries retain their calculations. Older partial rows without their own date or time inherit the parent trade's clock. A parent's rows at the same clock settle together, so the app does not invent a sequence or drawdown. Opening a historical calculated trade in the edit form shows its current P&L; saving that form records its result as actual P&L. The profile has no default risk setting.

Backtest studio supports SMA crossover and RSI mean reversion on clearly labelled synthetic samples or an OHLC CSV. Its strategy risk-percentage setting and calculated results are separate from actual-P&L journal entries. Signals use completed candles and fill at the following open. Stops take priority when a bar touches both stop and target. Backtests are research results and do not modify your personal journal.

## Import closed trade results

Choose **Import CSV** in your own journal, select a UTF-8 CSV, check the column mapping, then preview before importing. Supported inputs include TradingView strategy trade lists and compatible closed-position history exports. This is a trade-result importer; the backtest studio's price CSV serves a separate purpose. TradingView exports each report tab separately, so use its [trade-list export](https://www.tradingview.com/support/solutions/43000613680-how-to-export-strategy-data/), rather than a performance-summary CSV. Account-history columns [vary by broker](https://www.tradingview.com/support/solutions/43000786138-what-is-the-account-manager/).

Map the close date or date/time and net dollar P&L. Map the instrument and direction, or choose explicit defaults when they are missing. An entry/exit Type column excludes entry rows so the same result is not counted twice. Reliable Trade # or Position ID columns combine closes into one parent; Order IDs identify individual closes. Inspect this grouping in the preview. No risk, R, fill prices, or TP stages are inferred.

Ambiguous dates such as `03/04/2026` require your MDY or DMY choice. Exported wall-clock times are retained at minute precision; timezone suffixes are not converted. Missing times use midnight with a warning. Amounts must be net USD results; fees are not deducted again and other currencies are not converted.

The importer accepts comma, tab, or semicolon delimiters and quoted cells, up to 512 KB, 1,000 data rows, and 500 parent trades per file. A parent can contain up to 50 closes. Reimported identities are skipped, never silently updated; existing manual entries are not automatically matched to CSV rows. A group identity includes its first close time; changed first-close times or reused IDs require care. Correct an existing imported trade in the journal rather than importing a changed version of it.

## Deposits and withdrawals

Use **Cash flow** to record dated deposits or withdrawals separately from trade results. They change account cash and can affect the size of later historical percentage-risk entries. They do not count as trading profit, wins, losses, or trading drawdown. Trading-performance equity excludes funding; account cash includes it. Funding records, their notes, and their CSV export are private to the account owner.

## Resetting

**Reset form** clears unsaved fields and attachments on a new trade. When editing, **Revert changes** reloads that saved trade; it does not erase your journal.

**Reset journal** removes all saved trades, cash flows, and trade image attachments from your own journal. Your account, profile, visibility, and starting balance stay in place, and the balance returns to that starting amount. Review the displayed counts and type `RESET` to confirm. If another tab changes the journal before you confirm, reopen the dialog to review the latest version.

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
