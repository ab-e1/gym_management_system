---
title: Sales always charge the plan price; discounts are separate plans
author: Ab-e1
date: 2026-11-27
branch: refactor/membeship-enrollemnt-flow
cost: { minutes: 191, tokens: 702004 }
id: l-1848b5b0
scope: repo
status: active
src: agent
touches:
  - src/config/connection.ts
  - src/services/auth/session.service.ts
  - src/services/membership.service.ts
  - src/services/payment.service.ts
  - bun.lock
  - package.json
  - src/tests/unit/startupGuards.test.ts
  - src/utils/otp.ts
  - src/services/plan.service.ts
  - src/services/users/member.service.ts
---

## Decided
A sale's amount is always the plan's price, read on the server. Requests do not
send an amount. Enrollment used to accept an optional `amount` from the client,
so any staff session could record 1 birr for a 2500-birr plan, and revenue
stats would show whatever the client sent.

Gyms do give discounts (students, seasonal promotions). They are modelled as
plans: the owner creates "Monthly - Student" or a seasonal plan and archives it
when it ends. Only the owner sets prices, and stats can group sales by plan.

## Tried and ruled out
- Keeping an optional `amount` override: lets staff set any price.
- A discount field on the sale for v1: needs permission rules and an audit
  trail. If owners ask for one-off discounts later, add it owner-only with a
  required reason, on top of plan-based discounts.

## Watch out
Do not add `amount` back to `salePaymentSchema`. `z.object` strips unknown keys,
so a client that still sends `amount` gets no error; the value is ignored.

In the code: `salePaymentSchema` in src/schema/payment.schema.ts;
`sellMembership` in src/services/membership.service.ts charges `plan.price`.
Spec: docs/superpowers/specs/2026-11-27-membership-sales-design.md.
