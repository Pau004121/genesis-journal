# Hosted journal backend

`worker/api.js` exports `handleApi(request, env)`. The Worker entry point calls it for API routes; non-API requests return `null`. `env.DB` is the Sites-managed D1 binding. `worker/domain.js` contains pure accounting functions shared by the API and browser preview.

## Identity and privacy

Visitors can create a username/password account without email or ChatGPT. `worker/auth.js` verifies password sessions on the server. Optional ChatGPT sign-in remains available through Sites. Identity resolution prefers a valid password session and otherwise accepts the platform's trusted `oai-authenticated-user-id` header. Browser-submitted owner IDs, usernames, or profile IDs never establish authorization. Email is neither required, stored, nor returned. A public site can be browsed anonymously; journal changes require an authenticated owner.

The optional ChatGPT path uses a normal top-level anchor to `/signin-with-chatgpt?return_to=%2F`; Dispatch handles sign-in and callbacks. Identity headers must never be synthesized by production browser code or accepted from untrusted clients at a self-hosted edge. When a ChatGPT visitor adds password credentials, the credential record uses the existing owner key, preserving their profile, trades, and images. Accounts are not merged by matching a public handle or display name. Local ChatGPT test identities are handled only by the separate local adapter, excluded from production builds.

Passwords contain 15–128 characters and are not trimmed. Each password uses a random salt and scrypt with `N=16384`, `r=8`, `p=5`, and a 32-byte derived key. This is one of the memory/CPU tradeoffs documented in the [OWASP password storage guidance](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html). Only password hashes and salts are stored, never plaintext passwords.

The browser receives an opaque, random 32-byte session token in the `__Host-genesis_session` cookie with `Path=/`, HttpOnly, Secure, SameSite=Lax, and a seven-day maximum age. There is no Domain attribute. The database stores only the token's SHA-256 hash and a seven-day expiry. Session lookup also checks the credential version, allowing recovery to revoke previously issued sessions. Password authentication is separate from journal ownership; usernames are login identifiers, while the stable owner key scopes stored records. Loopback HTTP development uses the separate `genesis_session` cookie; other non-HTTPS hosts cannot sign in.

Registration returns a random 256-bit recovery code once. The formatted code is 64 hexadecimal characters in groups of eight; matching ignores case, whitespace, and hyphens. Only its SHA-256 hash is stored. Recovery atomically consumes the old code, changes the password, replaces the code, advances the credential version, and revokes all password sessions. It clears the current cookie and does not automatically sign in. There is no email reset. Recovery requires saving the replacement code before signing in again.

Authentication endpoints enforce persistent per-IP and per-username rate limits in 15-minute windows before expensive hashing, including attempts for nonexistent accounts. Password login performs a dummy derivation for unknown usernames. At most two password derivations run concurrently within one Worker isolate. Password login/recovery return generic credential errors. Cookie state is verified server-side; authentication secrets never use localStorage. All authentication mutations require same-origin requests and JSON bodies bounded to 8 KB. Authentication responses use `Cache-Control: no-store`.

Append-only migration `0003_password_auth.sql` adds `auth_credentials`, `auth_sessions`, and `auth_rate_limits`. It neither changes existing owner keys nor copies or rewrites profiles and trades. Credential records store salt/hash, hashed recovery code, and an authentication version. Session expiry and rate-limit cleanup are bounded during authentication requests. Rate-limit keys hash the action and account/IP label instead of storing raw IP addresses.

Each visitor can own one profile. Public profile lists contain only public profiles. Private journals return 404 to other visitors. Public trade details and CSV exports omit notes; owner views include them. Stable authentication IDs and email addresses never appear in API responses. A submitted owner ID, profile ID, or account ID cannot grant permission: writes infer the profile from request identity, and trade updates/deletes are restricted to that profile.

Journal JSON mutations require the same Origin as the site and a body no larger than 1 MB. Authentication requests use their own smaller bounded JSON limit. Images use bounded multipart bodies, and research CSV requests have a 12 MB byte limit. All API responses disable caching to keep owner-specific data out of shared caches.

## Stored data and accounting

`profiles` stores the owner key, unique handle, display name, bio, starting balance, default risk percentage, visibility, and revision. `trades` stores separate rows of original journal inputs. There is no embedded JSON trade list and no imported local Python database.

For each chronological trade, cash risk is the current balance × that trade's risk percentage. A win adds cash risk × planned reward, a loss subtracts cash risk, and breakeven leaves the balance unchanged. Money settles to cents using decimal half-up rounding. Realized R uses the settled P&L divided by the cash risk. Date/time, creation time, then trade ID determine the replay order.

Editing a historical trade or starting balance replays the complete ledger, so later risks and balances update automatically. Editing the profile's default risk changes only future entries: every saved trade snapshots its own percentage. Unknown execution prices, stops, targets, and quantities remain `null` and export as empty CSV fields. Entries that would round risk or a winning result to zero are rejected.

Monthly results use exit date, with their curve beginning at the month's opening balance. A profile balance includes all saved trades. Month summaries, daily totals, equity points, and lifetime summaries are all derived from the same replay.

## API contract

- `GET /api/session`: `{user: {signed_in: true, auth_method: "password"|"chatgpt", username?, has_password}|null, profile: ownProfile|null}`.
- `GET /api/profiles`: `{profiles: publicSummaries[]}`.
- `GET /api/profile?handle=slug&month=YYYY-MM`: `{profile, summary, lifetime_summary, trades, daily, equity, months, selected_month, is_owner}`.
- `GET /api/trades.csv?handle=slug&month=YYYY-MM`: selected-month CSV, with notes only for the owner.
- `POST /api/profile`: creates or updates `{display_name, handle, bio, starting_balance, risk_percent, is_public}`. Returns `{profile, revision}`.
- `POST /api/trades`: adds `{date, time, session, symbol, side, planned_rr, risk_percent, outcome, notes}`. Returns `{profile, trade, month, revision}`.
- `POST /api/trades/update`: accepts `trade_id` and changed fields; omitted fields are preserved.
- `POST /api/trades/delete`: accepts `trade_id`; returns the removed trade and updated profile.

All mutation bodies may include `revision`. A stale revision returns 409 with a refresh instruction. Without one, safe independent changes retry against the newest profile revision.

## Password authentication API

All routes below use same-origin `POST` with JSON. Usernames contain 3–30 case-insensitive letters, numbers, or hyphens and must start and end with a letter or number. Login names are separate from public profile handles.

- `/api/auth/register`: `{username, password}`; returns HTTP 201 `{user, recovery_code}` and a session cookie. For an authenticated ChatGPT owner without password credentials, registration links to that same owner; otherwise it creates a fresh owner. Existing password accounts cannot register another username through this route.
- `/api/auth/login`: `{username, password}`; returns `{user}` and a new session cookie. Failed credentials return the same 401 message. Issuing a session checks that the verified password hash and authentication version are still current, preventing a concurrent password reset from creating a session from an old password.
- `/api/auth/reset`: `{username, recovery_code, password}`; returns `{recovery_code, chatgpt_signout}` after a successful reset, clears the password cookie, and requires a new sign-in. A code consumed by a concurrent reset cannot be reused.
- `/api/auth/logout`: `{}`; removes the presented password session, clears its cookie, and returns `{ok: true, chatgpt_signout}`. When the optional ChatGPT identity is also active, the browser follows the platform's sign-out route.
- `/api/auth/change-password`: `{current_password, password}`; requires an authenticated owner and the current password. It advances the credential version, revokes prior password sessions, and issues a replacement session for this browser. The saved recovery code remains valid until separately replaced or used for recovery.
- `/api/auth/recovery-code`: `{password}`; requires the current password and returns a replacement `{recovery_code}` once. A compare-and-swap prevents concurrent code changes from silently overwriting one another.

These routes cannot assign an owner from request JSON. Sensitive credential changes have their own authentication-version compare-and-swap, separate from journal revision numbers. Password reset and session revocation run in one atomic D1 batch. Recovery-code regeneration does not change journal records or balances.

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

Append-only, schema-only migrations live in `drizzle/`, tracked by `drizzle/meta/_journal.json`. There are no seed statements in migrations and no request-time schema changes. Sites applies hosted migrations during publication. The local adapter applies the same migrations to a separate disposable SQLite database.

## Tests

```text
node --test tests/api.test.mjs tests/domain.test.mjs
```

Tests use Node's native SQLite through a local D1-compatible adapter. They cover visitor identities, anonymous/public/private visibility, private notes, owner-only edits, CSRF, body/input bounds, handle uniqueness, percentage compounding, backdated replay, starting-balance changes, future-only default risk, stale revisions, concurrent additions, and CSV exports. Authentication tests additionally exercise registration, password sessions, recovery, revocation, rate limits, and ownership preservation.
