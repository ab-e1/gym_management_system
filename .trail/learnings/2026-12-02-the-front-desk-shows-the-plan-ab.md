---
title: "The front desk shows the plan running now, counts its own days, and shows stacked renewals as paid-until"
author: Ab-e1
date: 2026-12-02
branch: fix/omnibar-current-membership
cost: { minutes: 1, tokens: 3683 }
id: l-378c02c5
scope: repo
status: active
src: agent
touches:
  - src/services/omnibarSearch.service.ts
---

## Decided
- ACTIVE means a membership with status "active" whose dates contain now (startDate <= now <= endDate). "Not ended yet" is not enough: a renewal stacked after the current plan has not ended either, and the omnibar used to show it as the current plan.
- daysRemaining and endDate describe the running plan only. The end of all paid time (stacked renewals included) is a separate paidUntil field, so no field means two things and staff can see a member has already renewed.
- Someone whose only paid membership starts in the future is not ACTIVE (no check-in). While every sale starts immediately or stacks, this only happens when staff cancel the current plan while a renewal is stacked; the cause is the cancel leaving a gap, which belongs to memberships, not the omnibar.
- Cancelled memberships never count, not for ACTIVE and not as the EXPIRED one.
- The rule is one pure function used by both the phone and the name search, kept in the omnibar because the omnibar is its only user. Move it out when a second feature needs it.
## Tried and ruled out
- Counting daysRemaining to the end of all paid time: the card would show the current plan ending in 10 days next to "40 days remaining".
- An UPCOMING state: not needed while every sale starts immediately or stacks. Add it if sales that start on a chosen future date are ever added.
## Watch out
- The rule must not depend on the order the database returns memberships; relying on "newest end date first" was half of the original bug.
In the code: omnibarState, toPhoneCard and toCandidateCard in src/services/omnibarSearch.service.ts; unit tests in src/tests/unit/service/omnibarState.test.ts.
