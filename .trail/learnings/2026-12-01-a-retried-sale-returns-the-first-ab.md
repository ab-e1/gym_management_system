---
title: "A retried sale returns the first sale; the database index, not the code check, is what stops a double sale"
author: Ab-e1
date: 2026-12-01
branch: refactor/membeship-enrollemnt-flow
cost: { minutes: 105, tokens: 1087729 }
id: l-bf608e64
scope: repo
status: active
src: agent
touches:
  - ".agents/PROJECT_STATE.md"
  - src/services/enrollment.service.ts
  - src/tests/e2e/enrollment.api.test.ts
  - src/tests/integration/enrollment.service.test.ts
  - src/controllers/membership.controller.ts
  - src/routes/membership.route.ts
  - src/schema/membership.schema.ts
  - src/services/membership.service.ts
  - src/tests/e2e/membership.api.test.ts
  - src/tests/integration/membership.service.test.ts
---

## Decided
- Every sale (enrollment and purchase) requires an `Idempotency-Key` header, a UUID the client makes once per sale attempt and resends on each retry. It is a header, not a body field: it describes the attempt, not the sale (Stripe pattern, IETF Idempotency-Key draft). Required, not optional: no client existed yet, and tightening later would break clients.
- A key that matches a sale for the same member returns that original sale with 200 and `outcome: "already_recorded"`, so the retry gets the answer the lost response would have given. A 409 here would show the desk an error for a sale that succeeded.
- The same key for a different member (purchase: member id; enrollment: phone) gets 409 `IDEMPOTENCY_KEY_REUSED` and never includes the other sale.
- The key lookup returns the sale or undefined; each service decides what it means. It does not return an HTTP-style result.

## Tried and ruled out
- Putting the key in the request body (inside `paymentData` and at the top level): clients had to send it twice, and it mixed request metadata into the sale data.
- A plain, non-unique index: fine for speed, but two requests at the same moment both pass the code check and both sell.

## Watch out
- The code check only catches retries (the first sale has committed). Simultaneous requests are stopped by the unique index on `(gym_id, idempotency_key)`; the second one fails instead of replaying, which is accepted.
- In purchase the lookup must come after the member row lock, so a retry that races its original waits and then finds it. Moving it above the lock makes simultaneous same-key purchases error instead of replay.
- The header is read by its own middleware into `c.get("idempotencyKey")`, not through `validate()`: there is one `validData` slot per request and a second validate would overwrite the body.
In the code: src/middleware/idempotency.middleware.ts, src/services/membership.service.ts (findSaleByIdempotencyKey, replaySale, SaleResult), src/db/schema.ts (payments.idempotencyKey, payments_gym_idempotency_key_unique).
