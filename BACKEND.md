# Hosted journal backend

`worker/api.js` exports `handleApi(request, env)`. The Worker entry point calls it for API routes; non-API requests return `null`. `env.DB` is the Sites-managed D1 binding. `worker/domain.js` contains pure accounting functions shared by the API and browser preview.

## Identity and privacy

Visitors create a username/password account without email or an external identity provider. `worker/auth.js` verifies password sessions on the server. Only a valid, unexpired, version-matched opaque session establishes identity. Browser-submitted owner IDs, usernames, profile IDs, or hosting-platform identity headers never establish authorization. Email is neither required, stored, nor returned. A public site can be browsed anonymously; journal changes require an authenticated owner.

There is no provider sign-in route, header fallback, or account linking by a claimed public handle. New registration generates a stable owner key on the server. Existing password credentials retain their owner key and associated profiles, trades, and images. Public display names and profile handles are independent of authorization.

Passwords contain 15–128 characters and are not trimmed. Each password uses a random salt and scrypt with `N=16384`, `r=8`, `p=5`, and a 32-byte derived key. This is one of the memory/CPU tradeoffs documented in the [OWASP password storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html). Only password hashes and salts are stored, never plaintext passwords.

The browser receives an opaque, random 32-byte session token in the `__Host-genesis_session` cookie with `Path=/`, HttpOnly, Secure, SameSite=Lax, and a seven-day maximum age. There is no Domain attribute. The database stores only the token's SHA-256 hash and a seven-day expiry. Session lookup also checks the credential version, allowing recovery to revoke previously issued sessions. Password authentication is separate from journal ownership; usernames are login identifiers, while the stable owner key scopes stored records. Loopback HTTP development uses the separate `genesis_session` cookie; other non-HTTPS hosts cannot sign in.

Registration returns a random 256-bit recovery code once. The formatted code is 64 hexadecimal characters in groups of eight; matching ignores case, whitespace, and hyphens. Only its SHA-256 hash is stored. Recovery atomically consumes the old code, changes the password, replaces the code, advances the credential version, and revokes all password sessions. It clears the current cookie and does not automatically sign in. There is no email reset. Recovery requires saving the replacement code before signing in again.

Authentication endpoints enforce persistent per-IP and per-username rate limits in 15-minute windows before expensive hashing, including attempts for nonexistent accounts. Password login performs a dummy derivation for unknown usernames. At most two password derivations run concurrently within one Worker isolate. Password login/recovery return generic credential errors. Cookie state is verified server-side; authentication secrets never use localStorage. All authentication mutations require same-origin requests and JSON bodies bounded to 8 KB. Authentication responses use `Cache-Control: no-store`.

Append-only migration `0003_password_auth.sql` adds `auth_credentials`, `auth_sessions`, and `auth_rate_limits`. It neither changes existing owner keys nor copies or rewrites profiles and trades. Credential records store salt/hash, hashed recovery code, and an authentication version. Session expiry and rate-limit cleanup are bounded during authentication requests. Rate-limit keys hash the action and account/IP label instead of storing raw IP addresses.

## Vercel front door

`vercel.json` externally rewrites every app path to one fixed HTTPS Worker origin. An explicit root rule serves the upstream `/index.html`; the remaining paths use the catch-all rule. The browser's URL remains on Vercel; requests are neither framed nor redirected to the backend. HTML, JavaScript, API endpoints, CSV responses, and gated images share this route. There is no Node or Edge proxy Function and no application data is persisted by the routing layer. The existing D1/R2 bindings remain the sole journal and image stores.

Dependency installation and the build command are disabled for Vercel. Its output directory is the intentionally empty `vercel-public/`, because static files take precedence over rewrites. The backend's own build and deployment continue separately. The destination is fixed in configuration, not accepted from a query parameter or user header. Rewrite caching is disabled by the catch-all header rule; authenticated API responses use `Cache-Control: no-store`, while public HTML is revalidated with `no-cache`.

The old backend origin redirects only root-path `GET` and `HEAD` requests to configured `PUBLIC_ORIGIN`, using HTTP 308 and preserving the query string. It does not redirect `/index.html`, assets, API requests, or image requests. Vercel's explicit root rewrite targets `/index.html`, so it cannot enter a redirect loop. No redirect is applied without a valid configured public origin or when the request already uses that origin. The redirect is uncached; public HTML uses revalidation and authenticated API responses remain `no-store`.

Set the Worker environment variable `PUBLIC_ORIGIN` to the exact production Vercel HTTPS origin, such as `https://your-project.vercel.app`. The shared origin helper accepts that configured origin in addition to the request's own origin; it does not accept arbitrary subdomains, paths, preview URLs, forwarded hosts, or `null` origins. Browser Origin is preserved across the proxy, and write requests still require the normal fetch-site and content/body checks. An allowed Origin never grants identity.

The host-only `__Host-genesis_session` cookie has no Domain attribute, so the browser stores it for the Vercel host that delivers the response. Subsequent same-origin requests forward the cookie through the rewrite. Cookie contents remain opaque and are verified only by the backend. Verify cookie forwarding and clearing on the deployed front door, for example with an anonymous logout request and its expired Set-Cookie response.

The backend sees the proxy's network address rather than a reliable per-visitor Cloudflare IP. Requests whose Origin exactly matches configured `PUBLIC_ORIGIN` use a deliberate shared IP budget of 120 authentication attempts per 15 minutes. Per-account limits remain eight logins and five register/reset attempts per window, and the two-KDF concurrency cap remains active. This Origin-based budget adjustment grants no identity; the server does not trust arbitrary forwarded client-IP headers.

Vercel documents external rewrites separately from Function execution. This setup therefore avoids introducing the Hobby Function payload cap into the app's existing 5 MB image and 12 MB research-request paths. Deployment verification must still exercise actual upload and response sizes at the public front door. See [external rewrites](https://vercel.com/docs/routing/rewrites), [configuration and filesystem precedence](https://vercel.com/docs/project-configuration/vercel-json), and [Function limits](https://vercel.com/docs/functions/limitations).

Each visitor can own one profile. Public profile lists contain only public profiles. Private journals return 404 to other visitors. Public trade details and CSV exports omit notes; owner views include them. Stable authentication IDs and email addresses never appear in API responses. A submitted owner ID, profile ID, or account ID cannot grant permission: writes infer the profile from request identity, and trade updates/deletes are restricted to that profile.

Journal JSON mutations require the same Origin as the site and a body no larger than 1 MB. Authentication requests use their own smaller bounded JSON limit. Images use bounded multipart bodies, and research CSV requests have a 12 MB byte limit. All API responses disable caching to keep owner-specific data out of shared caches.

## Stored data and accounting

`profiles` stores the owner key, unique handle, display name, bio, starting balance, visibility, and revision. Its old `risk_percent` column remains an internal compatibility value: profile edits preserve it and new profiles initialize it to one. There is no configurable profile-wide risk default. `trades` stores separate rows of original journal inputs. There is no embedded JSON trade list and no imported local Python database.

New manual entries store the actual signed net dollar result in nullable `actual_pnl_input`. A value of zero is a recorded result, distinct from `null`. Replay settles this amount to cents and adds it directly to cash. Positive, negative, and zero settled amounts determine win, loss, and breakeven automatically. Fees are already included in the entered net result and are not deducted again. Cash settlements are sorted by close date/time, then stable parent creation time, parent ID, and row order.

An entry can instead supply `partial_closes`, up to 50 `{tp_hit, pnl, date?, time?}` rows. Each signed row amount settles to cents first; the server sums those cents with BigInt and stores the resulting actual P&L. Partial rows are authoritative. A simultaneously supplied scalar total must agree or the mutation returns 400. Each close can have its own date/time, while the whole record remains one parent trade.

Omitted row date or time components inherit the parent's corresponding component. Explicit null, blank, or invalid dates/times are rejected. Existing JSON rows without date/time keep their original shape and inherit the parent clock; no SQL migration or data rewrite is required. Rows from the same parent at the same resolved clock settle as one event. Thus old undated +$10/-$5 rows remain one +$5 cash movement, without an invented peak or drawdown between the rows. Distinct recorded clocks produce distinct settlements, including zero-net events needed to retain activity and TP metadata.

`replayTrades` exposes derived chronological `close_events`. Each event identifies its parent with `trade_id` and its contributing rows with `partial_indices`; `partial_index` is the sole index or null, and `close_count` is the contributing row count. Events include resolved date/time, `exit_time`, settled P&L, target tags, and before/after cash. They do not contain raw notes, owner IDs, images, or storage JSON. A single actual result or legacy calculated entry has one settlement at its parent clock.

Settlements from different parents interleave before cash-dependent legacy sizing. For example, initial $1,000, a +$100 partial, a 1% legacy 1:2 win, and then a +$200 partial produce $11 risk, $22 legacy profit, and $1,322 final cash. Future partial profit is never available to an earlier trade. Equity and drawdown use this event timeline even when a whole parent nets to zero.

Actual-P&L entries expose `risk_amount`, `risk_percent`, `risk_amount_input`, and `r_multiple` as `null`; their original risk cannot be inferred from profit alone. Optional planned R:R is stored separately in nullable `actual_planned_rr_input`. The old non-null `planned_rr` column retains a valid compatibility value to satisfy the original database check, but this value is ignored for actual entries. Outward `planned_rr` is `null` unless actual R:R metadata was supplied, and metadata never changes P&L.

Migration `0005_actual_pnl.sql` only adds nullable `actual_pnl_input`, `actual_planned_rr_input`, `tp_hit`, and `fib_target` columns. Existing financial inputs are not backfilled or rewritten. Actual mode takes precedence when its input is non-null. Otherwise `risk_amount_input` from migration `0004_cash_risk.sql` selects legacy cash-risk mode, and null cash input preserves the original captured-percentage calculation. Legacy risk, P&L, and R remain unchanged after migration.

Migration `0006_partial_closes.sql` adds nullable `partial_closes_json` without rewriting prior entries. API responses expose a normalized `partial_closes` array, not the storage JSON. Legacy and single-result entries expose an empty array. Nonempty partial rows select actual-P&L mode even if the cached scalar is absent; replay always derives the total from the rows.

Editing history or starting balance replays the complete candidate ledger before saving. Actual dollar results stay fixed; legacy cash risks stay fixed; percentage inputs retain their original compounding. A partial API edit without financial fields preserves the existing mode. Saving the new browser form records an actual result, directly or through partial rows, and converts a historical calculated entry to that result. Unknown execution prices, stops, targets, and quantities remain `null` and export as blank fields.

Parent date/time and `entry_time` remain the recorded anchor/default clock. `exit_time`, `first_close_time`, and `last_close_time` describe the resolved close range. Parent balance snapshots are cash before its first close and after its last close, so interleaved settlements from other parents may lie between them. Use the parent's P&L to measure its contribution; subtracting these two snapshots can include other trades.

Actual losses can exceed available cash and leave a negative balance. Signed inputs and resulting cash enforce an exact-cent representation bound of `2^52 - 1` cents. Existing cash-risk entries still require positive risk no larger than their pre-trade balance, so a mixed-history edit that makes one of those entries unfunded is rejected atomically. Legacy inputs that settle a risk or a winning result to zero are also rejected. These risk checks do not apply to a recorded actual result, where zero legitimately means breakeven.

R statistics use only known R values, with `r_trades_count` reporting coverage. R:R metadata uses its own known subset and `rr_trades_count`. If trades exist but every R or R:R value is unknown, the corresponding average or total is `null`, rather than an invented zero. A real known breakeven R of zero remains part of its known subset. Daily responses similarly include `r_trades_count` and set `r_multiple` to `null` when that day has no known R. P&L, wins, losses, expectancy, and drawdown still include every trade.

TP hit is optional integer metadata: `null` means not recorded, zero means No TP or Other close / SL, and 1–1000 label numbered targets. A derived `tp_hits` array contains unique sorted positive tags; it contains zero only when no positive tag exists and an explicit zero was recorded. The compatibility `tp_hit` field is the highest derived hit, zero, or null. For an entry without partial rows, the previous single tag remains its only known hit. Earlier targets are never inferred.

`tp_hit_counts` counts each target at most once per trade. `tp_recorded_count` counts tagged trades once, so overlapping numbered bins may sum above that count. `tp_partial_pnl` and `tp_partial_count` use only explicitly recorded partial allocations, including repeated rows at one target. BigInt cent sums preserve signed allocation totals. A single total with a historical TP tag contributes no invented partial allocation. Zero-tag residual amounts can contribute to the allocation map even when that trade is excluded from the No TP trade-count bin because it also hit a positive target. Untagged partial rows contribute to total P&L but not a target allocation map.

TP tags remain independent of net outcome: a trade can hit targets before closing at an overall loss. `fib_target` is optional, trimmed, single-line text of up to 80 characters; no price anchors or automatic Fibonacci target prices are inferred.

Backtest strategy configuration still uses its own percentage risk controls and calculated results. Those research results are separate from actual-P&L journals and do not modify saved trade inputs.

Monthly results use actual settlement dates, with opening cash derived from earlier events. A profile balance includes the complete replay. A parent appears once in each month where it has settlements, and once per active day, even if several partial rows closed there. Its monthly/day outcome uses that period's combined portion. Lifetime trade count and outcome use the parent once with its whole result, so monthly trade counts and wins/losses are not additive across months. P&L amounts remain additive.

`trades` always contains full editable parents. `period_trades` contains selected-month parent projections: `pnl`, `period_pnl`, and the actual-result projection are the month's combined result, `lifetime_pnl` is the full result, and `partial_closes`/TP tags contain only the selected rows. `date`, `time`, and `exit_time` describe the last selected close; `parent_date` and `parent_time` retain the original anchor. Month and day statistics group parent IDs within their respective periods, while drawdown and equity follow the underlying settlement sequence. Target hits and allocated target P&L use the same selected rows. `months` is derived from settlement months, not an unrelated parent anchor. Editing must look up the full parent by ID; posting a period's subset as a replacement breakdown would remove other months' closes.

## API contract

- `GET /api/session`: `{user: {signed_in: true, auth_method: "password", username, has_password: true}|null, profile: ownProfile|null}`.
- `GET /api/profiles`: `{profiles: publicSummaries[]}`.
- `GET /api/profile?handle=slug&month=YYYY-MM`: `{profile, summary, lifetime_summary, trades, period_trades, close_events, daily, equity, months, selected_month, is_owner}`. Full parents and period projections both apply owner/public note and image visibility checks.
- `GET /api/trades.csv?handle=slug&month=YYYY-MM`: selected-month CSV, with notes only for the owner.
- `POST /api/profile`: creates or updates `{display_name, handle, bio, starting_balance, is_public}`. Returns `{profile, revision}`. A supplied `risk_percent` cannot change the internal legacy value.
- `POST /api/trades`: adds `{date, time, session, symbol, side, actual_pnl?, partial_closes?, planned_rr?, tp_hit?, fib_target?, notes?}`. Supply a single `actual_pnl` or a nonempty partial breakdown. Returns `{profile, trade, month, revision}`. The server derives settled P&L and outcome; a submitted outcome cannot override the actual result.
- `POST /api/trades/update`: accepts `trade_id` and changed fields; omitted fields are preserved.
- `POST /api/trades/delete`: accepts `trade_id`; returns the removed trade and updated profile.
- `POST /api/journal/reset`: requires `{confirmation: "RESET", revision: currentRevision}`; clears only the authenticated owner's trade history and image metadata, preserving profile and account. Returns `{profile, revision, deleted_trades, deleted_images}`.

All mutation bodies may include `revision`. A stale revision returns 409 with a refresh instruction. Without one, safe independent changes retry against the newest profile revision.

Journal reset is the exception: its explicit current revision is mandatory and never retried against a newer journal. Missing revision returns 400; stale revision returns 409.

On an actual-P&L entry, optional `planned_rr` is either 0.01–100 or `null`. Across all modes, `tp_hit` is an integer 0–1000 or `null`, and `fib_target` is a single line of up to 80 characters or `null`. Omitting optional fields on a partial edit preserves them; explicit `null` clears optional metadata, and blank Fib text is normalized to `null`. Legacy calculated entries still require their original planned R:R unless converted to actual mode. Clearing optional metadata never clears P&L. Sending `actual_pnl: null`, booleans, or a non-finite value is rejected rather than silently switching financial modes.

`partial_closes` must be an array, never `null`, with at most 50 rows. Each row's `pnl` is a finite signed amount and `tp_hit` is null or an integer 0–1000. Optional `date` uses YYYY-MM-DD and optional `time` uses HH:MM; absent components inherit the parent, while explicit invalid or null components reject. Omitting the array preserves an existing breakdown. Sending `[]` clears a breakdown while retaining its current total unless a replacement `actual_pnl` is supplied; the resulting single settlement uses the parent clock. A no-op empty array on a legacy entry without a breakdown preserves its financial mode. Changing only the scalar while existing rows disagree is rejected; edit the rows or clear them explicitly. CSV adds JSON-valued `partial_closes` and `tp_hits` cells with normal CSV escaping.

Selected-month CSV exports use `period_trades`, including only that month's close rows. `pnl`/`period_pnl` report the selected portion and `lifetime_pnl` reports the full parent. Additional fields include `parent_date`, `parent_time`, selected `first_close_time`/`last_close_time`, and `close_count`. Notes remain owner-only. This export is a period report, not a full-parent replacement payload.

For existing integrations, explicit `risk_amount` or `risk_percent` retains the previous cash-risk or percentage-risk paths when no actual P&L is present. The current browser does not send those fields. A new entry without any supported financial input is rejected. CSV includes actual inputs and target metadata; unknown risk, R, and planned R:R export as blank fields. Existing legacy inputs continue to export their original values.

## Password authentication API

All routes below use same-origin `POST` with JSON. Usernames contain 3–30 case-insensitive letters, numbers, or hyphens and must start and end with a letter or number. Login names are separate from public profile handles.

- `/api/auth/register`: `{username, password}`; returns HTTP 201 `{user, recovery_code}` and a session cookie for a fresh server-generated owner. Existing password accounts cannot register another username through this route.
- `/api/auth/login`: `{username, password}`; returns `{user}` and a new session cookie. Failed credentials return the same 401 message. Issuing a session checks that the verified password hash and authentication version are still current, preventing a concurrent password reset from creating a session from an old password.
- `/api/auth/reset`: `{username, recovery_code, password}`; returns `{recovery_code}` after a successful reset, clears the password cookie, and requires a new sign-in. A code consumed by a concurrent reset cannot be reused.
- `/api/auth/logout`: `{}`; removes the presented password session, clears its cookie, and returns `{ok: true}`.
- `/api/auth/change-password`: `{current_password, password}`; requires an authenticated owner and the current password. It advances the credential version, revokes prior password sessions, and issues a replacement session for this browser. The saved recovery code remains valid until separately replaced or used for recovery.
- `/api/auth/recovery-code`: `{password}`; requires the current password and returns a replacement `{recovery_code}` once. A compare-and-swap prevents concurrent code changes from silently overwriting one another.

These routes cannot assign an owner from request JSON. Sensitive credential changes have their own authentication-version compare-and-swap, separate from journal revision numbers. Password reset and session revocation run in one atomic D1 batch. Recovery-code regeneration does not change journal records or balances.

Profile starting balance is $100–$100,000,000; actual P&L may be positive, negative, or zero within the supported exact-cent range. Optional planned R:R is 0.01–100, TP hit is 0–1000, and Fib target is at most 80 characters. The 0.01%–10% risk range applies only to legacy percentage inputs and strategy backtests. Names are limited to 60 characters, bios to 500, tickers to 20, and notes to 2,000. Handles contain 3–30 lowercase letters, numbers, or hyphens. Dates must be valid and no later than 2100-12-31. Each journal supports up to 5,000 entries.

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

Journal reset requires an authenticated owner, the exact confirmation string, and a fresh explicit revision. One D1 batch advances that owner's profile revision and conditionally deletes their trade rows. Foreign keys remove attached image metadata. A losing compare-and-swap cannot erase trades added since the confirmation snapshot. Reset keeps credentials, sessions, profile identity, bio, visibility, and starting balance; subsequent empty summaries and equity begin at the starting balance.

Image keys are collected before the reset and private-object cleanup runs after metadata commits. Failed cleanup or a concurrent image upload can leave private orphan bytes, but removed metadata makes them inaccessible through every image endpoint. Cleanup is best effort and cannot broaden another owner's access or delete their objects. The displayed deleted-image count is based on the reset snapshot. The browser separately offers a draft-only form reset, which makes no destructive API request.

Append-only, schema-only migrations live in `drizzle/`, tracked by `drizzle/meta/_journal.json`. There are no seed statements in migrations and no request-time schema changes. Sites applies hosted migrations during publication. The local adapter applies the same migrations to a separate disposable SQLite database.

## Tests

```text
node --test tests/api.test.mjs tests/domain.test.mjs
```

Tests use Node's native SQLite through a local D1-compatible adapter. They cover visitor identities, anonymous/public/private visibility, private notes, owner-only edits, CSRF, body/input bounds, handle uniqueness, signed and partial results, null R coverage, unique TP hits, exact partial allocations, legacy calculations, backdated replay, starting-balance changes, stale revisions, concurrent additions, and CSV exports. `tests/dated-partials.test.mjs` checks event interleaving, legacy undated compatibility, real event drawdown, midnight/month boundaries, period TP subsets, unique parent counts, privacy, and SQLite restart persistence. `tests/journal-reset.test.mjs` verifies two-owner isolation, confirmation/revision checks, reset-versus-insert races, empty-journal reset, retained login/profile fields, and inaccessible images after failed cleanup. Authentication tests exercise registration, password sessions, recovery, revocation, rate limits, and ownership preservation. Worker integration tests cover canonical-root redirects and proxy paths that must stay redirect-free.
