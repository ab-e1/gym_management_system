# Membership Sales Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every membership that is sold is created together with its payment in one transaction, through enrollment (new people) or purchase (existing members).

**Architecture:** One shared `sellMembership(tx, ...)` in `membership.service.ts` locks the member, charges the plan price, stacks the dates and inserts membership + payment. `enrollment` (by phone) and the new `purchaseMembership` (by member id) only decide who is buying, then call it. The payment-free `POST /membership` create is removed.

**Tech Stack:** Bun, Hono, Drizzle ORM on Postgres, Zod 4, `bun test`.

**Spec:** `docs/superpowers/specs/2026-11-27-membership-sales-design.md`

## Global Constraints

- Work one task at a time with the user: explain the problem in the code, discuss, then the user or Claude writes it. One commit per task, Conventional Commits, ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Every new test must fail on the old code (check by reverting the fix once).
- Verify each task with `bun check` (no type errors) and `bun test --parallel=1` (0 fail).
- Services take `gymId` first (helpers that take a db handle take it first, then `gymId`), and return `{ ok, data, status }` / `{ ok: false, error: { code, message, details? }, status }`.
- Validate everything before the first write in a transaction; after a write, only throw.
- The amount is always `plan.price`; requests never send an amount.
- `referenceCode` stays optional.
- Update the endpoint table in `.agents/PROJECT_STATE.md` in the task that changes an endpoint.

## Review Focus

- A plan archived between the omnibar lookup and the sale: 404, and nothing is saved (Task 2 test).
- A member id from another gym sent to purchase: 404, never a sale in the other gym (Task 2 test).
- Enrollment with a missing plan must not leave a created member behind (Task 3 test).
- Two purchases at once for a member whose membership has expired: the second stacks after the first instead of both starting today (Task 1 test).
- The same idempotency key sent for a different member: 409, never someone else's sale (Task 4 test).

---

### Task 1: `sellMembership` with member lock and server price; enrollment uses it

**Files:**
- Modify: `src/schema/membership.schema.ts` (add `salePaymentSchema`)
- Modify: `src/schema/enrollment.schema.ts` (use it; `amount` removed)
- Modify: `src/services/membership.service.ts` (add `findActivePlan`, `sellMembership`; drop `.for("update")` from `resolveMembershipStartDate`)
- Modify: `src/services/enrollment.service.ts` (plan via `findActivePlan`, sale via `sellMembership`)
- Test: `src/tests/integration/membership.service.test.ts`, `src/tests/e2e/enrollment.api.test.ts`, `src/tests/unit/zSchema/enrollment.schema.test.ts`, `src/tests/integration/enrollment.service.test.ts` (drop `amount` from calls)

**Interfaces:**
- Produces:
  - `salePaymentSchema = z.object({ paymentMethod: z.enum(paymentMethodEnum.enumValues), referenceCode: z.string().trim().min(1).optional() })`, `type SalePayment = z.infer<typeof salePaymentSchema>`
  - `type MembershipPlan = typeof membershipPlans.$inferSelect`
  - `findActivePlan(db: DbOrTx, gymId: string, planId: string): Promise<MembershipPlan | undefined>` (this gym, not archived)
  - `sellMembership(tx: Transaction, gymId: string, staffId: string, memberId: string, plan: MembershipPlan, payment: SalePayment): Promise<{ membership: Membership; payment: Payment }>`: locks the member row (`FOR UPDATE`) first, then start/end dates, inserts membership, calls `recordPayment(..., tx)` with `amount: plan.price`, throws if it fails. Returns no expected errors: callers validate before calling.

- [ ] **Step 1: Write the failing tests**
  - e2e `enrollment.api.test.ts`: `"charges the plan price even if the request sends an amount"`: POST with `paymentData: { paymentMethod: "cash", amount: 1 }` → 201, `data.newMembershipPayment.amount === 2500`.
  - integration `membership.service.test.ts`, new `describe("sellMembership")`: `"two sales at once for an expired member stack instead of overlapping"`: member with one membership whose `endDate` is in the past; run two `connection.transaction(tx => sellMembership(tx, gymId, staffId, memberId, plan, { paymentMethod: "cash" }))` with `Promise.all`; sort the two new memberships by `startDate`; expect `second.startDate.getTime() === first.endDate.getTime()`.
  - unit `enrollment.schema.test.ts`: replace the amount tests with `"drops an amount sent by the client"`: parse with `amount: 2500` → success, `"amount" in result.data.paymentData === false`.

- [ ] **Step 2: Run them and see them fail**
  Run: `bun test --parallel=1 src/tests/e2e/enrollment.api.test.ts src/tests/integration/membership.service.test.ts src/tests/unit/zSchema/enrollment.schema.test.ts`
  Expected: the amount test gets `1`; `sellMembership` is not exported; the schema keeps `amount`.

- [ ] **Step 3: Implement the interfaces above**
  Enrollment keeps its current response shape (`newMember`, `newMembership`, `newMembershipPayment`) in this task; Task 3 changes it.

- [ ] **Step 4: Verify**
  Run: `bun check && bun test --parallel=1`. Expected: no type errors, 0 fail. Then remove the member lock line once and confirm the stacking test fails.

- [ ] **Step 5: Commit** `fix(membership): sell through one function that locks the member and charges the plan price`

---

### Task 2: `POST /members/:id/purchase`; remove the `POST /membership` create

**Files:**
- Modify: `src/schema/membership.schema.ts` (add `purchaseSchema`; remove `createMembershipSchema`)
- Modify: `src/services/membership.service.ts` (add `purchaseMembership`; remove `createMembership`)
- Modify: `src/controllers/member.controller.ts` (add `purchaseMembership`), `src/controllers/membership.controller.ts` (remove `createMembership`)
- Modify: `src/routes/member.route.ts` (add the route), `src/routes/membership.route.ts` (remove POST)
- Modify: `.agents/PROJECT_STATE.md` (endpoint table)
- Test: `src/tests/integration/membership.service.test.ts`, `src/tests/e2e/membership.api.test.ts`, `src/tests/e2e/member.api.test.ts`

**Interfaces:**
- Consumes: `findActivePlan`, `sellMembership`, `SalePayment` (Task 1)
- Produces:
  - `purchaseSchema = z.object({ planId: z.string().uuid(), paymentData: salePaymentSchema })`
  - `type SaleResult = { outcome: "new" | "returned" | "renewed"; member: Member; membership: Membership; payment: Payment }`
  - `purchaseMembership(gymId: string, staffId: string, memberId: string, planId: string, payment: SalePayment)`: one transaction: member by id + gym `FOR UPDATE`; missing or `isDeleted` → 404 `NOT_FOUND`; `banned` → 403 `MEMBER_BANNED`; plan missing → 404 `NOT_FOUND`; `inactive` → set `active`; then `sellMembership`. Success: 201 with `SaleResult`, `outcome: "renewed"`.
  - Route: `POST /api/v1/members/:id/purchase` (owner, staff); non-UUID id → 400, like `getMemberById`.

- [ ] **Step 1: Move and write the tests**
  - Replace `describe("createMembership")` with `describe("purchaseMembership")`, keeping its cases (end date, 404 member, 404 plan, banned now `MEMBER_BANNED`, staff id is not a member, stacking on an active membership, concurrent purchases). Later describes read memberships created here; keep creating them through `purchaseMembership`.
  - New: `"records the payment at the plan price"` (payment row exists, `amount === plan.price`); `"an expired member's new membership starts now"`; `"reactivates an inactive member"`; `"refuses an archived member with 404"`; `"404 for a member of another gym, and nothing is written"`; `"404 for an archived plan, and nothing is written"`.
  - e2e: move the POST auth/validation/create tests to `POST /api/v1/members/:id/purchase` in `member.api.test.ts`; in `membership.api.test.ts`, seed `createdMembershipId` through the purchase endpoint and add `"POST /api/v1/membership no longer exists"` → 404.

- [ ] **Step 2: Run them and see them fail**
  Run: `bun test --parallel=1 src/tests/integration/membership.service.test.ts src/tests/e2e/member.api.test.ts src/tests/e2e/membership.api.test.ts`
  Expected: `purchaseMembership` not exported; the route answers 404.

- [ ] **Step 3: Implement the interfaces above, and remove the old create (service, controller, route, schema)**

- [ ] **Step 4: Verify** `bun check && bun test --parallel=1`. `grep -rn "createMembership" src` finds nothing.

- [ ] **Step 5: Commit** `feat(membership): sell to existing members through POST /members/:id/purchase`

---

### Task 3: Enrollment: `ALREADY_A_MEMBER`, `outcome`, small steps

**Files:**
- Modify: `src/services/enrollment.service.ts`
- Modify: `.agents/PROJECT_STATE.md` (response shape)
- Test: `src/tests/integration/enrollment.service.test.ts`, `src/tests/e2e/enrollment.api.test.ts`

**Interfaces:**
- Consumes: `findActivePlan`, `sellMembership`, `SaleResult` (Tasks 1–2)
- Produces:
  - Response data is `SaleResult` (`outcome: "new"` or `"returned"`), replacing `newMember` / `newMembership` / `newMembershipPayment`.
  - Existing, not archived member → 409 `ALREADY_A_MEMBER`, `details: { memberId, name }`. Banned → 403 `MEMBER_BANNED` (was `FORBIDDEN`).
  - A private step `resolveEnrollee(tx, gymId, userData)` returns `{ ok: true, member, outcome }` or an error result; no `let ...: any`.

- [ ] **Step 1: Write the failing tests**
  - `"answers ALREADY_A_MEMBER with the member id for an active member"`, and the same for an expired member: 409, `error.details.memberId === existing.id`, no new membership.
  - `"returns outcome new for a new person"`, `"returns outcome returned for an archived member"`.
  - `"a missing plan leaves no member behind"`: unknown `planId` with a new phone → 404, and no member row with that phone.
  - Banned case expects `MEMBER_BANNED`. Update the other tests to the `SaleResult` field names.

- [ ] **Step 2: Run and see them fail** `bun test --parallel=1 src/tests/integration/enrollment.service.test.ts src/tests/e2e/enrollment.api.test.ts`

- [ ] **Step 3: Implement**

- [ ] **Step 4: Verify** `bun check && bun test --parallel=1`; `grep -n "any" src/services/enrollment.service.ts` finds no `: any`.

- [ ] **Step 5: Commit** `fix(enrollment): point existing members to purchase and report what the sale did`

---

### Task 4: Idempotency key (first database migration)

**Files:**
- Create: `drizzle/0000_baseline.sql`, `drizzle/0001_payment_idempotency_key.sql`, `drizzle/meta/*` (generated)
- Modify: `package.json` (scripts `db:generate`, `db:migrate`)
- Modify: `src/db/schema.ts` (`payments.idempotencyKey`, unique index on `(gym_id, idempotency_key)`)
- Modify: `src/services/membership.service.ts`, `src/services/enrollment.service.ts`, both controllers
- Modify: `.agents/PROJECT_STATE.md` (migrations workflow, header)
- Test: `src/tests/integration/membership.service.test.ts`, `src/tests/integration/enrollment.service.test.ts`, `src/tests/e2e/member.api.test.ts`

**Interfaces:**
- Produces:
  - `payments.idempotencyKey: text("idempotency_key")`, nullable; `uniqueIndex("payments_gym_idempotency_key_unique").on(gymId, idempotencyKey)`.
  - Optional header `Idempotency-Key`, 1 to 255 characters, otherwise 400.
  - `sellMembership(..., payment, idempotencyKey?: string)` stores it on the payment.
  - `findSaleByIdempotencyKey(tx: Transaction, gymId: string, key: string): Promise<{ membership; payment } | undefined>`.
  - Both services, after locking the member (enrollment: phone lookup `FOR UPDATE`) and before any write: a match for the same member → 200 with the original sale and `outcome: "already_recorded"` (added to `SaleResult["outcome"]`); a match for another member → 409 `IDEMPOTENCY_KEY_REUSED`.

- [ ] **Step 1: Switch to migrations (ask the user before dropping local databases)**
  `bunx drizzle-kit generate --name baseline` before touching the schema; read the SQL. Recreate the local test database from it (`bunx drizzle-kit migrate`). Run the full suite: still green.

- [ ] **Step 2: Write the failing tests**
  - `"the same key twice sells once"` (purchase): two calls with key `k1` → one membership, one payment; second answer 200, `outcome: "already_recorded"`, same `payment.id`.
  - `"two simultaneous calls with the same key sell once"` (purchase, `Promise.all`).
  - `"the same key for a different member is refused"` → 409 `IDEMPOTENCY_KEY_REUSED`.
  - `"a retried enrollment returns the first sale"`: enroll a new phone twice with the same key → second 200 `already_recorded`, one member.
  - e2e: header longer than 255 → 400.

- [ ] **Step 3: Implement**: schema change, `bunx drizzle-kit generate --name payment_idempotency_key`, read the SQL, migrate; then the interfaces above.

- [ ] **Step 4: Verify** `bun check && bun test --parallel=1`.

- [ ] **Step 5: Commit** `feat(payments): make sales idempotent with an Idempotency-Key header` (migrations included)

---

### Task 5: Omnibar: drop `UPGRADE`

**Files:**
- Modify: `src/services/omnibarSearch.service.ts` (`OmnibarAction` type, ACTIVE actions)
- Test: `src/tests/integration/omnibarSearch.service.test.ts:136`, `src/tests/e2e/search.api.test.ts:415`

- [ ] **Step 1:** Change both tests to expect `["CHECK_IN", "RENEW_EARLY"]` for an active member; run them, see them fail.
- [ ] **Step 2:** Remove `"UPGRADE"` from the type and the ACTIVE branch.
- [ ] **Step 3: Verify** `bun check && bun test --parallel=1`.
- [ ] **Step 4: Commit** `fix(omnibar): stop offering an upgrade the backend does not do`
