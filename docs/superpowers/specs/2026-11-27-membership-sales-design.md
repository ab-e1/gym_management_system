# Membership sales: one way to sell, always with its payment

## Why

Renewals record no money. `POST /enrollment` answers 409 for any existing
member, so the only way to renew is `POST /membership`, which creates a
membership without a payment. The original design planned a separate
`POST /payments` call that was never built, and two calls can never be
atomic anyway: if the second one fails, the gym has an active membership
with no money behind it. Payments and stats (the next features) are only as
true as this data.

## Goals

- Every membership that is sold is created together with its payment, in one
  transaction.
- The front desk has one clear action per situation: a new person joins, or
  an existing member buys a plan.
- One shared function holds every money rule, so a future online payment
  (payment link, member app) reuses it.

## Non-goals (later, when a gym asks)

Partial payments (members always pay in full), refunds, freezing, choosing a
future start date, plan upgrades with credit for unused days, leads, check-in,
one-off discounts typed at the desk, and payment verification (checking a
Telebirr/bank transaction with the provider; that comes with a unique
reference code in v2).

## Anti-goals

- Renewing the wrong person because a typed phone belongs to someone else.
- A membership without a payment, or a payment for the wrong amount.
- A GET request that changes data (the omnibar only reads).

## Approaches considered

- **A. One endpoint by phone for everyone.** Simple for the client, but it
  renews whoever owns the typed phone, and needs rules for a typed name that
  differs from the stored one.
- **B. Two business actions sharing one core (chosen).** Enrollment for new
  or archived people (by phone), purchase for existing members (by id). Both
  call `sellMembership`. It is explicit, each endpoint takes only what it
  needs, and it finishes the original design instead of replacing it.

## Design

### `POST /enrollment`: a new person joins (by phone)

- Phone not in this gym: create the member.
- Archived: restore it (`isDeleted: false`, `status: "active"`).
- Banned: 403 `MEMBER_BANNED`.
- Existing, not archived: 409 `ALREADY_A_MEMBER` with `memberId` and `name`,
  so the desk can switch to purchase.
- Then `sellMembership`.

### `POST /membership`: an existing member buys a plan (by id)

Body: `{ memberId, planId, paymentData }`. Decided during Task 2: the route
stays `POST /membership` (the planned `POST /members/:id/purchase` was
dropped); it now requires `paymentData`, so a renewal without payment gets
400. The service is `purchaseMembership`.

- Not in this gym, or archived: 404 (archived members return through
  enrollment).
- Banned: 403 `MEMBER_BANNED`.
- `inactive`: set back to `active`.
- Then `sellMembership`.

It serves the omnibar's `RENEW`, `RENEW_EARLY` and `ASSIGN_MEMBERSHIP`
actions. The start date picks itself: stacked after an active membership,
otherwise now.

### `sellMembership(tx, ...)` in `membership.service.ts`

Runs inside the caller's transaction and never commits by itself.

1. Lock the member row (`FOR UPDATE`). Sales to one member run one after
   another, so two at once cannot both stack on the same end date. This
   replaces the lock on the active membership, which locks nothing when the
   membership has expired.
2. Load the plan (this gym, not archived), or 404.
3. Amount = `plan.price`. The request no longer sends an amount.
4. Start = `resolveMembershipStartDate`, end = `calculateMembershipEndDate`.
5. Insert the membership, then the payment.
6. Return member, membership, payment and `outcome`: `"new"`, `"returned"`
   or `"renewed"`.

### Discounts

A discount is a plan: the owner creates plans such as "Monthly – Student" or a
seasonal promotion, and archives them when they end. The price still comes
from the server, only the owner sets prices, and stats can group sales by
plan. One-off discounts typed at the desk are a later feature (owner-only,
with a reason), and nothing here blocks them.

### Double sales

- `referenceCode` stays optional, as today.
- An `Idempotency-Key` header, stored with the payment and unique per gym,
  makes a repeated request return the first sale instead of selling twice.
  It is checked after the member lock, so a double click waits and then
  finds the first sale.

### Removed

- The payment-free create behind `POST /membership`: the route now sells
  through `purchaseMembership`.
- The omnibar's `UPGRADE` action, until a real upgrade exists.

## Order of work (one commit each)

1. `sellMembership` with member lock and server price; enrollment uses it.
2. `POST /membership` becomes a paid purchase (`purchaseMembership`).
3. Enrollment: 409 `ALREADY_A_MEMBER`, `outcome`, split into small steps.
4. Idempotency key.
5. Omnibar: drop `UPGRADE`.

Step 4 changes the database schema, so it comes with the decision to switch
from `drizzle-kit push` to generated migrations.

## Left to the builder

Exact error messages, test names, and where the 409 details live in the
error shape (follow the existing `{ code, message }` envelope plus a
`details` field).
