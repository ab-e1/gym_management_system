---
title: "A sale made by mistake is voided by the owner or an admin, never deleted"
author: Ab-e1
date: 2026-12-07
branch: feat/void-membership
cost: { minutes: 181, tokens: 473235 }
id: l-f3221945
scope: repo
status: active
src: agent
touches:
  - CLAUDE.md
  - docs/reviews/2026-12-02-full-code-review.md
  - src/services/omnibarSearch.service.ts
  - src/tests/integration/omnibarSearch.service.test.ts
  - src/tests/unit/service/omnibarState.test.ts
  - src/services/membership.service.ts
  - src/routes/membership.route.ts
  - src/db/schema.ts
---

## Decided
- Gyms give no refunds. Undoing a sale only fixes a staff mistake, so it is a void, not a cancel or a delete.
- Only the owner and admins can void; staff tell them about the mistake. This blocks the "take cash, then cancel the sale" theft.
- A void is final and keeps the sale on record with who voided it, when and why. A second void is refused with 409 and the first reason stays.
- A sale's state lives only in its status (active, expired, voided). Memberships have no soft-delete any more; members and plans still do, because archiving them is real.
- Nobody sets "expired" by hand. Only the expiry job does.

## Tried and ruled out
- Voiding by soft-deleting the sale: it hid the mistake from the owner and allowed undoing it.
- Keeping is_deleted next to the voided status: a guard kept reading is_deleted after the void stopped writing it, so a second void silently overwrote the first.
- Using updatedAt as "voided at": any later change to the row overwrites it.

## Watch out
- The "not voided yet" check sits inside the UPDATE, so two voids at the same moment cannot both win. Keep it there rather than in a separate select.
- Renaming the cancelled status to voided was easy only because no real data exists yet. With real gyms this needs a migration.

In the code: voidMembership in src/services/membership.service.ts, PATCH /membership/:id/void in src/routes/membership.route.ts, voided_at, voided_by and void_reason on memberships in src/db/schema.ts.
