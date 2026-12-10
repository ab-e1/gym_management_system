---
title: "A sale made by mistake is voided by the owner only, never deleted, and the plans behind it move up"
author: Ab-e1
date: 2026-12-10
branch: fix/voided-membership-renewal-stack
cost: { minutes: 1, tokens: 2445 }
id: l-1667f2d5
scope: repo
status: active
replaces: l-f3221945
src: agent
touches:
  - src/services/membership.service.ts
  - src/routes/membership.route.ts
  - src/db/schema.ts
---

## Decided
- Gyms give no refunds. Undoing a sale only fixes a staff mistake, so it is a void, not a cancel or a delete.
- Only the owner can void; staff and coaches tell the owner about the mistake. This blocks the "take cash, then cancel the sale" theft. The gym admin role was removed: it really meant the developer, whose support access is planned as read-only impersonation instead.
- A void is final and keeps the sale on record with who voided it, when and why. A second void is refused with 409 and the first reason stays.
- A sale's state lives only in its status (active, expired, voided). Memberships have no soft-delete; members and plans still do, because archiving them is real.
- Nobody sets "expired" by hand. Only the expiry job does.
- Voiding closes the gap it leaves: plans queued behind the voided one move up into its slot (or to now, if the slot had already begun), each keeping its own length in days. Plans in front of it, other members' plans, and voids of plans that had already ended move nothing.

## Tried and ruled out
- Voiding by soft-deleting the sale: it hid the mistake from the owner and allowed undoing it.
- Keeping is_deleted next to the voided status: a guard kept reading is_deleted after the void stopped writing it, so a second void silently overwrote the first.
- Using updatedAt as "voided at": any later change to the row overwrites it.
- Re-packing from now whenever a stacked plan is voided: it laid the next plan on top of the one still running, so the member lost paid days.
- Re-packing every plan not yet started: it pulled plans in front of the voided one back into its slot and opened a new gap in front of them.

## Watch out
- The "not voided yet" check sits inside the UPDATE, after the member lock, so two voids at the same moment cannot both win. A status read before the lock is stale by the time the lock is taken.
- The void takes the same member lock a sale takes. Without it a sale made at the same moment stacks on the old dates and the gap comes back.
- Renaming the cancelled status to voided was easy only because no real data exists yet. With real gyms this needs a migration.

In the code: voidMembership in src/services/membership.service.ts, PATCH /membership/:id/void (requiredRole("owner")) in src/routes/membership.route.ts, voided_at, voided_by and void_reason on memberships in src/db/schema.ts.
