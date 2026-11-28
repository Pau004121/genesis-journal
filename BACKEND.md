# Hosted journal backend

`worker/api.js` exports `handleApi(request, env)`. The Worker entry point calls it for API routes; non-API requests return `null`. `env.DB` is the Sites-managed D1 binding. `worker/domain.js` contains pure accounting functions shared by the API and browser preview.

## Identity and privacy

Sites owns sign-in. The server trusts only its `oai-authenticated-user-id` request header as the stable owner key. No custom password, session, OAuth, or account database is used. Email is neither stored nor returned. A public site can be browsed anonymously. Profile creation and journal changes require a signed-in visitor.

The browser starts authentication with a normal top-level anchor to `/signin-with-chatgpt?return_to=%2F`; Dispatch handles sign-in and callbacks. Identity headers must never be synthesized by production browser code. Local development test identities are handled only by the separate local adapter, which is excluded from production builds.

Each visitor can own one profile. Public profile lists contain only public profiles. Private journals return 404 to other visitors. Public trade details and CSV exports omit notes; owner views include them. Stable authentication IDs and email addresses never appear in API responses. A submitted owner ID, profile ID, or account ID cannot grant permission: writes infer the profile from request identity, and trade updates/deletes are restricted to that profile.

POST requests require the same Origin as the site, JSON content, and a body no larger than 1 MB. All API responses disable caching to keep owner-specific data out of shared caches.

## Stored data and accounting

`profiles` stores the owner key, unique handle, display name, bio, starting balance, default risk percentage, visibility, and revision. `trades` stores separate rows of original journal inputs. There is no embedded JSON trade list and no imported local Python database.

For each chronological trade, cash risk is the current balance × that trade's risk percentage. A win adds cash risk × planned reward, a loss subtracts cash risk, and breakeven leaves the balance unchanged. Money settles to cents using decimal half-up rounding. Realized R uses the settled P&L divided by the cash risk. Date/time, then trade ID, determine the replay order.

Editing a historical trade or starting balance replays the complete ledger, so later risks and balances update automatically. Editing the profile's default risk changes only future entries: every saved trade snapshots its own percentage. Unknown execution prices, stops, targets, and quantities remain `null` and export as empty CSV fields. Entries that would round risk or a winning result to zero are rejected.

Monthly results use exit date, with their curve beginning at the month's opening balance. A profile balance includes all saved trades. Month summaries, daily totals, equity points, and lifetime summaries are all derived from the same replay.

## API contract

- `GET /api/session`: `{user: {signed_in: true}|null, profile: ownProfile|null}`.
- `GET /api/profiles`: `{profiles: publicSummaries[]}`.
- `GET /api/profile?handle=slug&month=YYYY-MM`: `{profile, summary, lifetime_summary, trades, daily, equity, months, selected_month, is_owner}`.
- `GET /api/trades.csv?handle=slug&month=YYYY-MM`: selected-month CSV, with notes only for the owner.
- `POST /api/profile`: creates or updates `{display_name, handle, bio, starting_balance, risk_percent, is_public}`. Returns `{profile, revision}`.
- `POST /api/trades`: adds `{date, time, session, symbol, side, planned_rr, risk_percent, outcome, notes}`. Returns `{profile, trade, month, revision}`.
- `POST /api/trades/update`: accepts `trade_id` and changed fields; omitted fields are preserved.
- `POST /api/trades/delete`: accepts `trade_id`; returns the removed trade and updated profile.

All mutation bodies may include `revision`. A stale revision returns 409 with a refresh instruction. Without one, safe independent changes retry against the newest profile revision.

Profile starting balance is $100–$100,000,000; risk is 0.01%–10%; planned R:R is 0.01–100. Names are limited to 60 characters, bios to 500, tickers to 20, and notes to 2,000. Handles contain 3–30 lowercase letters, numbers, or hyphens. Dates must be valid and no later than 2100-12-31. Each journal supports up to 5,000 entries.

Each trade retains its chosen date, time, and session. Session values are `asia`, `london`, `new_york`, `overlap`, `other`, or `unspecified`; an omitted value defaults to `unspecified`, and partial edits preserve the saved value. Sessions are journal labels and do not alter risk, P&L, or replay order. CSV includes session immediately after entry/exit timestamps. Append-only migration `0002_trade_sessions.sql` adds a constant default for existing trades without modifying earlier migrations or financial inputs.

## Trade image attachments

Each trade can have up to four JPEG, PNG, or WebP images, each no larger than 5 MB. Uploads validate both declared MIME type and file signature. SVG, GIF, mismatched types, and empty files are rejected. Uploads require a signed-in owner and a same-origin multipart request before any R2 write. New attachments are private unless explicitly shared.

- `POST /api/images`: multipart fields `trade_id`, `file`, and optional `is_public` (`true` or `false`, default `false`). Returns `{image, revision}` with HTTP 201.
- `GET /api/images/:id`: streams the file for its owner, or for visitors only when both the profile and attachment are public. Private and unknown IDs return the same 404 response.
- `POST /api/images/delete`: owner-only JSON `{image_id}`, returning `{deleted: true, image_id, revision}`.

Trade detail responses include `images: [{id, url, name, content_type, byte_size, is_public}]`. Public readers see only shared images. Neither API responses nor HTML receive bucket object keys or public bucket URLs. Every fetch checks current profile visibility and uses `Cache-Control: no-store`, so making a profile private immediately gates later image requests.

The logical Sites R2 binding is `BUCKET`. Missing storage returns a clear 503 for image operations. D1 stores metadata in `trade_images`; bytes remain in private R2 objects. Image creation inserts metadata with a guarded count check inside an atomic D1 batch, so concurrent uploads cannot exceed four. Image add/delete increments the profile revision and update time.

Deleting an image or trade removes metadata first, then attempts bucket cleanup. Even if R2 deletion temporarily fails, the orphaned private bytes have no accessible API metadata. Uploads racing a trade deletion or the image limit delete their unreferenced objects. Migration `0001_trade_images.sql` appends the image table and indexes without altering the original migration.

## Concurrency

Each trade mutation reads the profile revision and computes the candidate replay. D1 `batch()` then performs a revision compare-and-swap followed by the trade write guarded by SQLite `changes() = 1`. D1 executes the batch atomically on the same connection. A conflicting revision performs no trade write and is retried, or returns 409 for an explicitly stale edit. Separate trade rows and unique IDs prevent concurrent additions from replacing one another.

Schema-only migrations live in `drizzle/0000_initial.sql` and `drizzle/meta/_journal.json`. There are no seed statements in migrations and no request-time schema changes. Sites applies hosted migrations during publication. The local adapter applies the same migration to a separate disposable SQLite database.

## Tests

```text
node --test tests/api.test.mjs tests/domain.test.mjs
```

Tests use Node's native SQLite through a local D1-compatible adapter. They cover two visitor identities, anonymous/public/private visibility, private notes, owner-only edits, CSRF, body/input bounds, handle uniqueness, percentage compounding, backdated replay, starting-balance changes, future-only default risk, stale revisions, concurrent additions, and CSV exports.
