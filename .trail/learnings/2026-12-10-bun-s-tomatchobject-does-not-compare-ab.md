---
title: "Bun's toMatchObject does not compare Date values"
author: Ab-e1
date: 2026-12-10
branch: fix/voided-membership-renewal-stack
cost: { minutes: 1, tokens: 2445 }
id: l-791337db
scope: repo
status: active
src: agent
touches:
  - src/tests/integration/membership.service.test.ts
---

## Watch out
- In Bun, expect({ d: new Date(1) }).toMatchObject({ d: new Date(2) }) passes: toMatchObject skips Date values. A date written inside a toMatchObject check is not checked at all, and the test stays green whatever the code stores.
- Compare dates on their own with toEqual (which does compare them), or turn them into numbers with getTime() first.

## Tried and ruled out
- Checking moved membership dates with toMatchObject({ startDate, endDate }): three deliberately broken versions of the void re-pack still passed until the dates were compared as numbers.

In the code: datesOf() in the "closing the gap behind a voided plan" tests and the voidedAt check in "records who voided the sale", both in src/tests/integration/membership.service.test.ts.
