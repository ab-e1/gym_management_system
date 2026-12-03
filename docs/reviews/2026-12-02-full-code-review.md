# Full Code Review: Gym Management System

**Date:** 2026-12-02 · **Branch:** `fix/omnibar-current-membership` (includes the uncommitted omnibar work)

**How this was reviewed:** I read every source file (about 6.5k lines) and the test suite (about 10.7k lines). I ran `bun check` (clean) and ran the suite two ways. Every bug marked **(reproduced)** was run against the local test database. Every other finding comes from reading the code.

---

## The short verdict

The core is better than most early-stage backends. Several of the hard things are done right:

- **Tenant safety.** Every service takes `gymId` first, and every query filters by it.
- **Money safety.** Sales run in one transaction that locks the member row. Idempotency keys are backed by a unique index, so the database itself refuses a double sale.
- **Login.** OTP codes are HMAC-hashed and compared in constant time. Attempts are capped, the row is locked, the response doesn't reveal whether the phone exists, and proxy IPs are only trusted when configured.
- **Errors.** Database errors are mapped in one place, and SQL never reaches the client.

**It is not ready to sell to a gym yet.** The gaps are mostly *operational*: no migrations, no way to create a gym, unvalidated config, and phone numbers in the logs. There are also *two authorization holes* and *a broken test command*. None of these needs a rewrite. All of them can be fixed one at a time.

Severity legend:
- 🔴 Must fix before any real gym uses it.
- 🟠 Must fix before launch.
- 🟡 Maintainability: fix as you touch the code.

---

## Part 1: Bugs and risks, most severe first

### 🔴 1. The test command runs only 200 of 517 tests, and 15 of those fail (reproduced)

- `CLAUDE.md:113` says `bun test --maxConcurrency=1`, and `package.json` says `"test": "bun test"`. Both give **200 tests run, 15 failures**.
- **Cause:** `src/tests/unit/login.service.test.ts:76` calls `mock.module("../../config/connection.ts")`. Bun runs every test file in **one process** by default, so that fake connection replaces the real one for every file that runs after it. Each integration and e2e file then fails in `beforeAll` (`connection.insert is not a function`), and **all of its tests are skipped without being counted**.
- `--maxConcurrency` only limits tests running at once *inside one file*. It does not isolate files from each other. `bun test --parallel=1` runs each file in its own process: **517 pass, 0 fail.**
- **Fix:** make the `test` script `bun test --parallel=1` and correct `CLAUDE.md`. The cleaner fix is to stop mocking the database in `login.service.test.ts` (see Part 4, point 5). Then plain `bun test` works too.
- **Why it's first:** every other fix in this review relies on a test suite you can trust.

### 🔴 2. The roles don't match their names

**a) `admin` can do less than `staff`.**
- These routes allow only `owner` and `staff`:
  - members: `member.route.ts:13`
  - memberships: `membership.route.ts:14`
  - enrollment: `enrollment.route.ts:10`
  - reading plans: `plan.route.ts:16`
- So an admin can only use search. The first gym that gives someone the admin role will find they can't do the front-desk job.

**b) `staff` can do owner-level things, and nobody records who did them.**
- **Ban and unban.** `updateMemberSchema` accepts `status: "banned"` (`user.schema.ts:14`), so staff can ban a member, and can unban one with `{status: "active"}`. Meanwhile the ban error itself tells staff to *"contact owner or admin to unban"* (`enrollment.service.ts:76`). That message is false today.
- **Memberships.** Staff can cancel memberships (`PATCH /membership/:id`) and delete or restore them (`DELETE /membership/:id`).
- **No trail.** No table records *who* cancelled, deleted or banned. When money is involved, the owner will ask.

**Fix:** first write the permission table as a decision (a proposal is below), then make the route guards follow it.

| Action | owner | admin | staff | coach |
|---|---|---|---|---|
| Search, view members/plans/memberships | ✅ | ✅ | ✅ | ✅ |
| Enroll, sell, create/edit member details | ✅ | ✅ | ✅ | ❌ |
| Ban/unban, cancel or delete a membership, archive a member | ✅ | ✅ | ❌ | ❌ |
| Plans (price list) | ✅ | ✅? | ❌ | ❌ |
| Staff management | ✅ | ❌ | ❌ | ❌ |

### 🔴 3. Sending DELETE twice undoes the delete (reproduced)

- All four DELETE handlers are *toggles*:
  - `member.service.ts:280`
  - `membership.service.ts:531`
  - `plan.service.ts:169`
  - `staff.service.ts:417`
- The probe's result: the first DELETE answered *"Member soft-deleted successfully"*, the second answered *"Member recovered successfully"*.
- On a weak mobile connection, the tablet resends a request when the response is lost. A retried DELETE therefore **brings the record back**, and the staff member sees "deleted".
- This is the same lesson as your Idempotency-Key work: **every request must be safe to retry.** HTTP defines DELETE as idempotent for this reason.
- **Fix:** DELETE always archives; if the record is already archived, it does nothing and still answers success. Restoring gets its own endpoint (`POST /:id/restore`), the same way staff already have `/rehire`. Rename the functions to say what they do (`archiveMember`).

### 🟠 4. Inputs that crash with 500 instead of being refused with 400 (reproduced)

| Input | What happens |
|---|---|
| `PATCH /members/:id` with `{}` | Validation passes, then Drizzle throws "No values to set" and the client gets **500**. `updateMemberSchema` lacks the "at least one field" `.refine` that the plan and staff schemas have. |
| Member name `"   "` (create) or `""` (update) | **Accepted.** `user.schema.ts:5` doesn't trim, and line 11 has no `min(1)`. The enrollment schema *does* trim, so the two disagree. |
| Plan price `3000000000` | Postgres error 22003 (number out of range), which isn't in `CLIENT_ERRORS`, so the client gets **500**. A huge `duration` builds an invalid `Date` and fails the same way. |
| Any name, email or reference code | No maximum length anywhere. |

**Fix (one rule, applied everywhere):** every string is `.trim().min(1).max(N)`, every number has a `.max()` that fits its column, and every PATCH schema refuses an empty body.

### 🟠 5. Member list search finds nothing for "0911…" (reproduced)

- The probe searched a member stored as `+251911223344`:
  - `"0911"` → **0 results**
  - `"0911223"` → **0 results**
  - `"911223"` → 1 result
- **Cause:** `member.service.ts:118-129` only normalizes a *complete* phone number. A partial number like "0911", which is what the front desk types, is searched as-is, and "0911" never appears inside "+251911…".
- The omnibar already handles this by stripping the leading `0`/`251` (`omnibarSearch.service.ts:380`). The member list doesn't, and the staff list has a third copy of the regex (`staff.service.ts:189`).
- **Fix:** one shared helper, for example `phoneSearchDigits(query)`, used by all three searches.

### 🟠 6. Phone numbers and SQL parameters end up in the logs

- **Request log.** `app.ts:16` uses `hono/logger`, which prints the full URL including the query string. The omnibar puts the phone number in the query string, so the test run itself printed `GET /api/v1/search/omnibar?query=0911112233`.
- **Error log.** `error.middleware.ts:67` runs `console.error(err)`. For database errors this prints the `DrizzleQueryError` message, which contains the SQL *and its parameters* (names, phones). Your own learning says this message must never reach the client, and writing it to a log file leaks it to whoever reads the log.
- You already built `maskPhone` for this, but only `sendOtp` uses it.
- **Fix:** use `pino`, which is already installed but unused, for structured logs. Log method, path *without* the query string, status, duration and a request id. For database errors log `cause.code` and the constraint name, not the message. Consider sending the search query in a POST body, or masking it in the log.

### 🟠 7. Login response time reveals which phone numbers belong to staff (from reading)

- `login.service.ts:57-126`:
  - An unknown phone gets an answer **immediately** (line 64).
  - A real staff phone first does a transaction and then an **SMS HTTP call that can take up to 8 seconds** (line 114).
- The body is identical, but the timing isn't, so an attacker can still find out which phone numbers belong to staff, which is exactly what the generic message is meant to prevent.
- **Fix:** answer first and send the SMS in the background (log any failure), or put it on a queue.

### 🟠 8. Time is stored without a timezone, and "end of day" uses the server's clock

- Every `p.timestamp(...)` in `db/schema.ts` creates `timestamp without time zone` columns.
  - Drizzle writes UTC.
  - `defaultNow()` writes the **database server's** local time.
  - If the database isn't set to UTC, `createdAt` and the dates the app writes disagree by hours.
- `calculateMembershipEndDate` (`membership.service.ts:79`) uses `setHours()`, which depends on the **app server's** timezone. Your learning already notes this: on a UTC server, memberships end at 02:59 Addis time the next day.
- **Fix:** switch the columns to `{ withTimezone: true }` (this needs a migration). Compute "end of day" explicitly in `Africa/Addis_Ababa`, or in a per-gym timezone if you'll ever expand. Until then, set `TZ` and check it at startup.

---

## Part 2: What's missing before a gym can use it

| # | Gap | Why it matters | Fix |
|---|---|---|---|
| 1 | **No migrations committed.** The `drizzle/` folder doesn't exist. | You can't review, replay or roll back schema changes. The first production deploy, and every change after it, is a guess. | `drizzle-kit generate`, commit the SQL, run `migrate` on deploy. Never `push` in production. |
| 2 | **No way to create a gym or its owner.** There's no endpoint and no seed script. | Onboarding your first customer means writing SQL by hand. | A `scripts/create-gym.ts` CLI is enough for now. |
| 3 | **Config isn't validated.** Only `OTP_HMAC_SECRET` and `TRUSTED_PROXY` stop the app at startup. | A missing `DATABASE_URL` becomes `postgres("none")` (`connection.ts:31`). If the database is down at boot, the server logs it and starts anyway (`server.ts:5-10`). `BETTER_AUTH_SECRET` is never checked. **`NODE_ENV=development` uses `TEST_DB_URL`** (`connection.ts:7`), so your dev data lives in the database the tests wipe. | One Zod schema for all env vars, parsed at boot, exits on error. Give dev its own `DEV_DB_URL`. |
| 4 | **Server lifecycle** | `/health` never touches the database, so a load balancer keeps routing to a broken instance. There's no graceful shutdown (SIGTERM → finish in-flight requests → close the pool). The startup log prints `undefined` when `PORT` is unset. | Health runs `SELECT 1`. Add a SIGTERM handler. |
| 5 | **HTTP hardening** | There's no body size limit, so one huge JSON request uses up memory. There are no security headers. There's no CORS policy, so a web front-end on another domain can't call the API. | `hono/body-limit`, `hono/secure-headers`, `hono/cors` with an explicit origin list. |
| 6 | **Expiry and retention** | The agreed cron job that writes `expired` doesn't exist yet. `notification_log`, `lastNotifiedDay` and `leads` are unused. Renewal reminders are what make an owner keep paying for the system. | Next feature after the fixes. |
| 7 | **Single instance only** | The OTP rate limiter lives in memory, so it resets on every deploy or restart and isn't shared between instances. | Fine on one VPS. Write that down as a known limit. |
| 8 | **No audit trail; payments can't be undone** | There's no record of who cancelled, deleted or banned, and no refund or void flow. | An `audit_log` table, and a refund that adds a negative-entry payment row instead of deleting one. |
| 9 | **No CI** | Nothing runs typecheck and tests on push. | A GitHub Action: `bun check && bun test --parallel=1` against a Postgres service container. |
| 10 | **The money unit is undocumented** | Is `price integer` in birr or santim? The front-end will guess. | Decide and document it. Santim is the usual choice: integers, divided by 100 for display. |
| 11 | **No API documentation** for whoever builds the front-end | They'll have to reverse-engineer the quirks listed in Part 3. | `@hono/zod-openapi` generates docs from your existing Zod schemas. |
| 12 | **Backups** | Nothing in the repo shows a Postgres backup *and a tested restore*. | `pg_dump` on a schedule, and restore it once to prove it works. |

---

## Part 3: Clean code and maintainability (🟡)

**1. The HTTP layer has no types.**
- `c.set("validData", …)` (`validate.middleware.ts:25`) stores the data as `any`, so every controller reads its body as `any`. Renaming a schema field will *not* fail `bun check`; it will fail in production.
- `createMiddleware<Env>(async (c: Context, …)` (`auth.middleware.ts:24`) throws away the `Env` typing, because writing `c: Context` overrides it.
- **Fix:** use Hono's built-in `validator` from `hono/validator` (or `@hono/zod-validator`). Then `c.req.valid("json")` is fully typed from the Zod schema.

**2. The same code is pasted many times.**
- **Path ids.** The `isValidUUID(id)` check plus its 400 response appears **13 times** across the controllers, and some services check the same thing again and answer *404* instead (`staff.service.ts:260`). Fix: validate route params once with a validator.
- **Service results.** `{ ok: false as const, error: {...}, status: 404 as ContentfulStatusCode }` is written about 60 times. Fix: two small helpers, `ok(data, status)` and `fail(code, message, status)`.

**3. One API, many contracts.** A front-end developer has to learn each endpoint's quirks:

| Area | What differs |
|---|---|
| Pagination keys | members `{total, totalMembers}`, memberships `{total, totalMemberships}`, staff `{total, totalStaff}`, plans `{total}` |
| Error codes | `UN_AUTHORIZED` vs `UNAUTHORIZED`; `NOT_VALID` vs `INPUT_VALIDATION_ERROR` vs `BAD_REQUEST` |
| Status codes | "Not archived" on rehire answers **404** (it should be 409, `staff.service.ts:709`); promoting a member returns 200 instead of 201 |
| Delete responses | members return a string (`member.controller.ts:92`), staff return an object, plans return the plan *plus* a message |
| Names | `userId` means *memberId* on memberships, and the schema error for `memberId` says "userId must be…" (`membership.schema.ts:5`) |
| Lookups | staff get/update/rehire accept a badge id *or* a user id; staff delete accepts only a badge id |
| Archived records | `getMemberById` returns archived members (`member.service.ts:169`); every other get-by-id hides them |
| Aliases | Two routes run the same search (`search.route.ts:15,21`); auth accepts both `phone` and `phoneNumber` |
| Field meaning | The omnibar's `totalFound` is really "how many were returned", capped at `limit` |

**Fix:** write the contract down once (envelope, error-code list, pagination shape, status-code rules) and bring endpoints in line as you touch them.

**4. Code written for a future that hasn't arrived (YAGNI: "you aren't gonna need it").** Delete it now and add it back when the feature lands:
- `pino` is a dependency but never imported.
- `roleEnum` is unused (`schema.ts:4`), and it still creates a type in the database.
- `TestResponse<any>`, a test-only type, lives in production code (`response.ts:24`).
- The `role` parameter on `getAllStaff` and on `promoteMemberToStaff` is never passed by any caller.
- `sendSms` has `sender/callback/from/timeoutMs` options that no caller uses. `sms.ts` is 349 lines for one POST, and its parser tries six places for an error message. Keep the one AfroMessage documents.
- `recordPayment` re-checks the UUID and re-reads a membership that its only caller created a moment earlier (`payment.service.ts:19-46`).
- These fallbacks can never run:
  - `?? { page: 1, limit: 10 }` (`plan.controller.ts:19`)
  - `plan || []`
  - `"Standard Plan"` (`omnibarSearch.service.ts:208`); the foreign key guarantees a plan name
  - `if (!session)` (`login.service.ts:270`)

**5. Thinking-out-loud comments.**
- Where:
  - `auth.middleware.ts:1,12`
  - `login.service.ts:25-28,31,42,67,87,94,106`
  - `membership.service.ts:113-115`
  - `sms.ts:73` ("i think this is for like chaging the res to a json right ?")
  - `plan.route.ts` ("//dleeteing a plan")
- Your newer comments (`connection.ts`, `otpRatelimit.ts`, `error.middleware.ts`) are the model to follow: they explain *why*, for the person reading in six months. Delete the rest.

**6. Copies that will drift apart.**
- The phone regex exists **three times** (`helpers.ts:1`, `member.service.ts:118`, `staff.service.ts:189`).
- Membership list and detail repeat the same select, joins and read-time expiry rule (also in your learnings).
- `membershipQuerySchema` re-declares page and limit instead of extending `paginationQuerySchema`.
- The "is this badge active" check is written three times (middleware, `sendOtp`, `verifyOtp`).
- `isTestEnv` is in both `connection.ts` and `drizzle.config.ts`.
- **The docs.** `CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, `.agents/AGENTS.md` and `.agents/PROJECT_STATE.md` overlap and **already disagree**:
  - `PROJECT_STATE` says 452 tests and lists the phoneNumber plugin you removed.
  - `CLAUDE.md` has the wrong test command.
  - `CLAUDE.md` is in `.gitignore` but tracked anyway.
  - Keep one source of truth and have the others link to it.

**7. Your own rule broken.** `or(...)!` (`staff.service.ts:209`) uses the non-null assertion your `CLAUDE.md` forbids. The fix is the `conditions` array pattern you already use in `member.service.ts`.

**8. Indexes.**
- These indexes duplicate one the unique constraint already creates: `user_phone_idx`, `verification_identifier_idx`, and `member_gym_id_idx` (the unique index on `(gym_id, phone)` already starts with `gym_id`).
- The `*_name_idx` indexes can't help an `ILIKE '%x%'` search, so they slow down writes and speed up nothing.
- Harmless at one gym's scale. Drop them, or use `pg_trgm` later.

**9. Small things.**
- The typo `resurectedUser`.
- `let conditions = [and(eq(...))]` (`member.service.ts:120`): it should be `const`, and the `and()` wrapper does nothing.
- File naming isn't consistent: `auth.routes.ts` vs `*.route.ts`; `users/member.service.ts` vs `omnibarSearch.service.ts`.

---

## Part 4: The test suite in detail

**Shape (with `--parallel=1`):** 517 tests in 30 files, split roughly into thirds:
- **Unit**, about 185 tests: schemas, helpers, OTP, rate limiter, SMS, error handler, and `omnibarState`.
- **Integration**, 158 tests: services against a real Postgres.
- **E2E**, 174 tests: `app.request()` through middleware, routing and the response envelope.

### What is genuinely good

- **Real Postgres wherever SQL holds the behavior.** Locks, unique indexes and transactions can't be mocked honestly, and you didn't try.
- **Concurrency tests for the scariest code.** They fire simultaneous requests with `Promise.all` at a double purchase, at an idempotency-key race, and at parallel OTP guessing (`membership.service.test.ts:302,343,376,699`, `auth.service.test.ts:853`). Most projects never test this.
- **Tenant isolation is tested.** Gym 2 can't see or change Gym 1's data.
- **The omnibar refactor.** `omnibarState` is a *pure* function: it takes `now` as an argument and never touches the database. Because of that, `src/tests/unit/service/omnibarState.test.ts` tests every state without a database. **This is the best pattern in the repo. Do more of it.**
- **A safety guard** refuses to run destructive tests against a non-local database.
- **Bug-first tests.** Fixes in the git history come with tests that fail on the old code.

### What is weak

1. **The runner is broken** (Finding 1). This matters most.
2. **Tests depend on each other.**
   - Each file wipes the shared tables in `beforeAll`, and later tests use data that earlier tests created. Example: the second test in `member.service.test.ts` only passes because the first one created `+251911223344`.
   - So you can't run a single test alone (`-t`), the order matters, and one failure causes others further down.
   - **Fix:** each test creates its own data with small factories (`makeGym()`, `makeMember(gymId)`, random phone numbers).
3. **Setup code copied into every file.**
   - Every e2e file hand-builds gyms, users, badges and sessions with hard-coded tokens (`"e2e-unauthorized-coach-token"`), 30-80 lines per file.
   - **Fix:** a `src/tests/support/` folder with factories and a `loginAs(gymId, role)` helper. That removes thousands of lines and makes the role tests below cheap to write.
4. **None of the bugs in Part 1 is caught by any test.** Specifically:
   - **No route × role table.** `admin` is never sent to the member, membership or enrollment routes, so the lockout was invisible. A single table-driven test (every route × every role → expected status) would have caught Finding 2 and will protect every future route.
   - No DELETE-twice test, no empty-PATCH test, no oversized-number test, no whitespace-name test.
   - No partial-phone search test on the member list.
   - **The clock is never frozen.** No test uses `setSystemTime`, so end-of-day, the expiry boundary, stacking at 23:59:59.999 and timezone behavior are tested against the real current time. The timezone bug can't be caught that way. Pass `now` into the time logic as `omnibarState` does, and run the time tests under `TZ=UTC` and `TZ=Africa/Addis_Ababa`.
5. **The wrong thing is mocked.**
   - `login.service.test.ts` mocks the database to unit-test a function that is *entirely* database orchestration. It repeats what the 34 real-DB tests in `auth.service.test.ts` already prove, and it is what breaks the runner. Delete it, or move anything unique in it into the integration file.
   - `sms.test.ts` mocking `fetch` is correct: that's an external network boundary.
6. **Weak assertions.**
   - About 40 `toBeDefined()` and `toBeTruthy()` checks (14 in `auth.service.test.ts`). A test that only checks "something is there" passes when the *wrong* thing is there. Check the actual value.
   - `result.data!` and `result.error!` hide type mismatches. Narrow with `if (!result.ok) throw …` instead.
7. **No coverage report.** `bun test --coverage` exists. Use it in CI to *find* untested branches, not to chase a number.

---

## Part 5: The rules

These are short, specific to this codebase, and each comes with its reason. They're meant to live in your `CLAUDE.md` once you agree with them.

### Clean code

1. **Each layer does one job.** A route wires up middleware. A controller reads the request, calls the service and maps the result. A service holds the business rules. *Why: when something breaks at midnight, you know which file to open.*
2. **Comments explain *why*, never *what*.** No thinking-out-loud in committed code. *Why: the code already says what it does; only a comment can say why.*
3. **Early returns, no nested ternaries.** *Why: you read top to bottom and every exit is visible.*
4. **No `any`, no `!`, no `as` except at a real boundary.** Types come from Zod (`z.infer`) and Drizzle (`$inferSelect`). *Why: the compiler can only protect code it can see.*
5. **One definition per fact.** One phone regex, enums from `pgEnum.enumValues`, one pagination schema, one result helper. *Why: two copies always drift apart.*
6. **Names state what is true.** `archiveMember`, not `deleteMemberToggle`; `memberId`, not `userId`. *Why: a misleading name causes bugs on its own.*
7. **No code for features that don't exist yet.** No unused parameters, options, dependencies or tables. *Why: every line has to be read and maintained, even dead ones.*

### Maintainability and correctness

8. **The tenant comes first:** every service takes `gymId` as its first argument. (Already your rule; keep it.)
9. **The database is the final guard.** A check in code gives a friendly error; a constraint or unique index is what actually guarantees the rule. Every "must be unique" or "must not overlap" rule needs both.
10. **Every write is safe to retry.** DELETE and PATCH are idempotent, and any POST that moves money takes an `Idempotency-Key`.
11. **Validate once, at the edge, and completely.** That means body, query *and* path params. Strings are trimmed and length-limited, numbers are limited to what their column holds, and an empty PATCH is refused.
12. **One API contract,** written down: the envelope, the error-code list, the pagination shape, and status codes:
    - 201 created
    - 200 also for a no-op
    - 400 bad input
    - 403 wrong role
    - 404 not found in this gym
    - 409 conflicts with the current state
13. **Permissions live in one table** (role → actions), not scattered across route files.
14. **Time is explicit.** Store `timestamptz`, compute business days in the gym's timezone, and pass `now` into logic instead of calling `new Date()` deep inside it.
15. **The schema changes only through committed migrations.**
16. **Docs have one source of truth;** agent files link to it instead of copying it.

### Product readiness (the launch gate)

17. Config is validated at boot, and the app exits on any error.
18. Migrations and a gym-onboarding script exist and have been run on a fresh database.
19. The health check reaches the database, and shutdown is graceful.
20. Logs are structured, carry a request id, and contain **no PII** (no phones, names or SQL parameters).
21. Backups run on a schedule, and a restore has been *tested*.
22. CI runs typecheck and the full test suite on every push, and red blocks a merge.
23. Every money change and permission change is written to an audit log.
24. Known limits are written down (for example: "single instance, because the OTP limiter lives in memory").

### Tests

25. `bun run test` runs **every** test and passes, or nothing merges.
26. Each test creates its own data and can run alone.
27. Use the real database for anything involving SQL; mock only the outside world (SMS, payment gateways).
28. Every bug fix starts with a test that fails on the old code. (You already do this.)
29. Time-dependent code takes `now`; tests freeze the clock and cover the boundaries (23:59:59.999, midnight, another timezone).
30. Assert values, not existence.
31. One route × role test table covers every endpoint.
32. Every lock or unique-index guarantee has a test that fires concurrent requests.

---

## Part 6: Suggested order, one fix at a time

| # | Fix | Size |
|---|---|---|
| 1 | Test command, then remove the DB mock in `login.service.test.ts` | small |
| 2 | Decide the permission table, then fix the route guards and add the route × role test | medium |
| 3 | Idempotent DELETE and separate restore endpoints | medium |
| 4 | Input bounds: empty PATCH, trim, max lengths and values | small |
| 5 | Remove PII from logs (pino, path without query, error code only) | small |
| 6 | Env validation, separate dev database, `SELECT 1` health check, graceful shutdown | small |
| 7 | Committed migrations and a gym-onboarding script | medium |
| 8 | `timestamptz` and explicit Addis end-of-day | medium |
| 9 | Shared partial-phone search helper | small |
| 10 | Typed validator (`c.req.valid`) and test factories (big maintainability gains) | large |
| 11 | Expiry cron, then renewal reminders (the features gyms pay for) | feature |
