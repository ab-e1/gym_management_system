import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { and, asc, eq } from "drizzle-orm";
import { connection } from "../../config/connection.ts";
import * as membershipService from "../../services/membership.service.ts";
import {
  gyms,
  gymStaff,
  members,
  membershipPlans,
  memberships,
  payments,
  sessions,
  users,
} from "../../db/schema.ts";

describe("membership service integration tests (TDD)", () => {
  let gymId: string;
  let memberId: string;
  let planId: string;
  let staffId: string;

  beforeAll(async () => {
    // 1. Wipe tables in reverse dependency order
    await connection.delete(payments);
    await connection.delete(memberships);
    await connection.delete(membershipPlans);
    await connection.delete(members);
    await connection.delete(sessions);
    await connection.delete(gymStaff);
    await connection.delete(users);
    await connection.delete(gyms);

    // 2. Seed primary test Gym
    const [gym] = await connection
      .insert(gyms)
      .values({
        name: "Membership Test Gym",
        slug: "membership-test-gym",
      })
      .returning();
    gymId = gym.id;

    // 3. Seed test CRM member
    const [member] = await connection
      .insert(members)
      .values({
        gymId,
        name: "Abebe Bikila",
        phoneNumber: "+251911000001",
      })
      .returning();
    memberId = member.id;

    // 4. Seed test operator/staff user (to test role restriction validation)
    const [staff] = await connection
      .insert(users)
      .values({
        name: "Staff User",
        phoneNumber: "+251911000002",
      })
      .returning();
    staffId = staff.id;

    await connection.insert(gymStaff).values({
      gymId,
      userId: staffId,
      role: "staff",
      status: "active",
    });

    // 5. Seed test 30-day membership plan
    const [plan] = await connection
      .insert(membershipPlans)
      .values({
        gymId,
        name: "Monthly Pass",
        price: 2500,
        duration: 30,
      })
      .returning();
    planId = plan.id;
  });

  afterAll(async () => {
    await connection.delete(payments);
    await connection.delete(memberships);
    await connection.delete(membershipPlans);
    await connection.delete(members);
    await connection.delete(sessions);
    await connection.delete(gymStaff);
    await connection.delete(users);
    await connection.delete(gyms);
  });

  describe("purchaseMembership", () => {
    const dayMs = 24 * 60 * 60 * 1000;
    const purchase = (
      targetMemberId: string,
      targetPlanId: string = planId,
      idempotencyKey: string = crypto.randomUUID(),
    ) =>
      membershipService.purchaseMembership(
        gymId,
        staffId,
        targetMemberId,
        targetPlanId,
        { paymentMethod: "cash" },
        idempotencyKey,
      );
    const addMember = async (
      name: string,
      phoneNumber: string,
      extra: Partial<typeof members.$inferInsert> = {},
    ) => {
      const [member] = await connection
        .insert(members)
        .values({ gymId, name, phoneNumber, ...extra })
        .returning();
      return member;
    };
    const membershipsOf = (targetMemberId: string) =>
      connection
        .select()
        .from(memberships)
        .where(eq(memberships.memberId, targetMemberId));

    test("creates an active membership that ends at the end of the plan's last day", async () => {
      const result = await purchase(memberId);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.status).toBe(201);
      const { membership } = result.data;
      expect(membership.gymId).toBe(gymId);
      expect(membership.memberId).toBe(memberId);
      expect(membership.planId).toBe(planId);
      expect(membership.status).toBe("active");

      const expectedEnd = new Date(membership.startDate.getTime() + 30 * dayMs);
      expect(membership.endDate.getDate()).toBe(expectedEnd.getDate());
      expect(membership.endDate.getHours()).toBe(23);
      expect(membership.endDate.getMinutes()).toBe(59);
      expect(membership.endDate.getSeconds()).toBe(59);
    });

    test("records the payment at the plan price, by the staff member who sold it", async () => {
      const result = await purchase(memberId);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const [payment] = await connection
        .select()
        .from(payments)
        .where(eq(payments.membershipId, result.data.membership.id));
      expect(payment.amount).toBe(2500);
      expect(payment.paymentMethod).toBe("cash");
      expect(payment.recordedBy).toBe(staffId);
    });

    test("stacks a renewal on the end date of the active membership", async () => {
      const member = await addMember("Stacking Member", "+251911000100");

      const first = await purchase(member.id);
      const second = await purchase(member.id);

      expect(first.ok && second.ok).toBe(true);
      if (!first.ok || !second.ok) return;
      expect(second.data.membership.startDate.getTime()).toBe(
        first.data.membership.endDate.getTime(),
      );
    });

    test("an expired member's new membership starts now", async () => {
      const member = await addMember("Expired Member Renewing", "+251911000103");
      await connection.insert(memberships).values({
        gymId,
        memberId: member.id,
        planId,
        startDate: new Date(Date.now() - 40 * dayMs),
        endDate: new Date(Date.now() - 10 * dayMs),
      });

      const before = Date.now();
      const result = await purchase(member.id);

      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const startedAgo = result.data.membership.startDate.getTime() - before;
      expect(Math.abs(startedAgo)).toBeLessThan(5000);
    });

    test("reactivates an inactive member", async () => {
      const member = await addMember("Inactive Member", "+251911000101", {
        status: "inactive",
      });

      const result = await purchase(member.id);

      expect(result.ok).toBe(true);
      if (result.ok) {
        // The response carries the member as they are after the sale.
        expect(result.data.outcome).toBe("renewed");
        expect(result.data.member.status).toBe("active");
      }
      const [after] = await connection
        .select({ status: members.status })
        .from(members)
        .where(eq(members.id, member.id));
      expect(after.status).toBe("active");
    });

    test("refuses a banned member with 403 MEMBER_BANNED and writes nothing", async () => {
      const member = await addMember("Banned Gym Member", "+251977889900", {
        status: "banned",
      });

      const result = await purchase(member.id);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.status).toBe(403);
      expect(result.error.code).toBe("MEMBER_BANNED");
      expect(await membershipsOf(member.id)).toHaveLength(0);
    });

    test("refuses an archived member with 404 (they return through enrollment)", async () => {
      const member = await addMember("Archived Member", "+251911000102", {
        isDeleted: true,
      });

      const result = await purchase(member.id);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.status).toBe(404);
      expect(await membershipsOf(member.id)).toHaveLength(0);
    });

    test("404 for a member of another gym, and nothing is written", async () => {
      const [otherGym] = await connection
        .insert(gyms)
        .values({ name: "Other Gym", slug: "membership-other-gym" })
        .returning();
      const [outsider] = await connection
        .insert(members)
        .values({
          gymId: otherGym.id,
          name: "Other Gym Member",
          phoneNumber: "+251911000104",
        })
        .returning();

      const result = await purchase(outsider.id);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.status).toBe(404);
      expect(await membershipsOf(outsider.id)).toHaveLength(0);
    });

    test("404 for an archived plan, and nothing is written", async () => {
      const member = await addMember("Retired Plan Buyer", "+251911000105");
      const [retiredPlan] = await connection
        .insert(membershipPlans)
        .values({
          gymId,
          name: "Retired Plan",
          price: 1000,
          duration: 30,
          isDeleted: true,
        })
        .returning();

      const result = await purchase(member.id, retiredPlan.id);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.status).toBe(404);
      expect(await membershipsOf(member.id)).toHaveLength(0);
    });

    test("404 for an unknown member id", async () => {
      const result = await purchase("00000000-0000-0000-0000-000000000000");

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.status).toBe(404);
      expect(result.error.code).toBe("NOT_FOUND");
    });

    test("404 when the id belongs to a staff user, not a member", async () => {
      const result = await purchase(staffId);

      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.status).toBe(404);
    });

    test("two purchases at once for the same member stack instead of overlapping", async () => {
      const member = await addMember("Concurrent Member", "+251911777777");

      const results = await Promise.all([purchase(member.id), purchase(member.id)]);

      const sold = results.map((result) => {
        if (!result.ok) throw new Error(`purchase failed: ${result.error.code}`);
        return result.data.membership;
      });
      const [first, second] = sold.sort(
        (a, b) => a.startDate.getTime() - b.startDate.getTime(),
      );
      expect(second.startDate.getTime()).toBe(first.endDate.getTime());
    });

    describe("Idempotency-Key", () => {
      const paymentsWithKey = (key: string) =>
        connection
          .select()
          .from(payments)
          .where(eq(payments.idempotencyKey, key));

      test("the same key twice sells once and returns the first sale", async () => {
        const member = await addMember("Retried Purchase", "+251911000201");
        const key = crypto.randomUUID();

        const first = await purchase(member.id, planId, key);
        const retry = await purchase(member.id, planId, key);

        expect(first.ok && retry.ok).toBe(true);
        if (!first.ok || !retry.ok) return;
        expect(first.status).toBe(201);
        expect(retry.status).toBe(200);
        expect(retry.data.outcome).toBe("already_recorded");
        expect(retry.data.payment.id).toBe(first.data.payment.id);
        expect(retry.data.membership.id).toBe(first.data.membership.id);
        expect(await membershipsOf(member.id)).toHaveLength(1);
        expect(await paymentsWithKey(key)).toHaveLength(1);
      });

      test("two calls at once with the same key sell once", async () => {
        const member = await addMember("Double Click", "+251911000202");
        const key = crypto.randomUUID();

        const results = await Promise.all([
          purchase(member.id, planId, key),
          purchase(member.id, planId, key),
        ]);

        const statuses = results.map((r) => r.status).sort();
        expect(statuses).toEqual([200, 201]);
        expect(await membershipsOf(member.id)).toHaveLength(1);
      });

      test("the same key for a different member is refused, without their sale", async () => {
        const first = await addMember("Key Owner", "+251911000203");
        const other = await addMember("Key Reuser", "+251911000204");
        const key = crypto.randomUUID();
        await purchase(first.id, planId, key);

        const result = await purchase(other.id, planId, key);

        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.status).toBe(409);
        expect(result.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
        expect(JSON.stringify(result.error)).not.toContain(first.id);
        expect(await membershipsOf(other.id)).toHaveLength(0);
      });

      test("one key used for two members at the same moment sells once", async () => {
        // Different members take different locks, so only the unique index on
        // (gym_id, idempotency_key) can stop the second sale.
        const a = await addMember("Race A", "+251911000205");
        const b = await addMember("Race B", "+251911000206");
        const key = crypto.randomUUID();

        const settled = await Promise.allSettled([
          purchase(a.id, planId, key),
          purchase(b.id, planId, key),
        ]);

        const sold = settled.filter(
          (r) => r.status === "fulfilled" && r.value.ok && r.value.status === 201,
        );
        expect(sold).toHaveLength(1);
        expect(await paymentsWithKey(key)).toHaveLength(1);
      });
    });
  });

  describe("getAllMemberships", () => {
    test("should return paginated memberships joined with member and plan details in desc createdAt order", async () => {
      // One page large enough for every membership this file creates, so the
      // member we look for is never pushed to page 2 by earlier tests.
      const result = await membershipService.getAllMemberships(gymId, 1, 100);

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.status).toBe(200);
        expect(result.data.length).toBeGreaterThanOrEqual(1);

        // Verify Abebe Bikila is present in the dataset
        const abebe = result.data.find((m) => m.memberName === "Abebe Bikila");
        expect(abebe).toBeDefined();
        expect(abebe?.planName).toBe("Monthly Pass");

        // Verify deterministic descending order by createdAt
        for (let i = 0; i < result.data.length - 1; i++) {
          const current = new Date(result.data[i].createdAt).getTime();
          const next = new Date(result.data[i + 1].createdAt).getTime();
          expect(current).toBeGreaterThanOrEqual(next);
        }

        expect(result.pagination.totalMemberships).toBeGreaterThanOrEqual(1);
      }
    });

    test("should filter memberships by userId", async () => {
      const result = await membershipService.getAllMemberships(
        gymId,
        1,
        10,
        undefined,
        memberId,
      );

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.status).toBe(200);
        expect(
          result.data.every((membership) => membership.userId === memberId),
        ).toBe(true);
      }
    });

    test("should dynamically compute status as expired when endDate is in the past", async () => {
      // 1. Create a membership that started 60 days ago (ended 30 days ago)
      const pastStart = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000);
      const pastEnd = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

      const [pastMembership] = await connection
        .insert(memberships)
        .values({
          gymId,
          memberId: memberId,
          planId: planId,
          startDate: pastStart,
          endDate: pastEnd,
          status: "active", // DB column still says active
        })
        .returning();

      // 2. Fetch single membership by ID
      const singleMembershipResult = await membershipService.getMembershipById(
        gymId,
        pastMembership.id,
      );
      expect(singleMembershipResult.ok).toBe(true);
      if (singleMembershipResult.ok) {
        // Must dynamically return expired!
        expect(singleMembershipResult.data.status).toBe("expired");
      }

      // 3. Fetch all memberships with statusFilter = "expired"
      const expiredMembershipsResult =
        await membershipService.getAllMemberships(gymId, 1, 10, "expired");
      expect(expiredMembershipsResult.ok).toBe(true);
      if (expiredMembershipsResult.ok) {
        const foundExpiredMembership = expiredMembershipsResult.data.find(
          (membership) => membership.id === pastMembership.id,
        );
        expect(foundExpiredMembership).toBeDefined();
        expect(foundExpiredMembership?.status).toBe("expired");
      }

      // 4. Fetch all memberships with statusFilter = "active"
      const activeMembershipsResult = await membershipService.getAllMemberships(
        gymId,
        1,
        10,
        "active",
      );
      expect(activeMembershipsResult.ok).toBe(true);
      if (activeMembershipsResult.ok) {
        const foundActiveMembership = activeMembershipsResult.data.find(
          (membership) => membership.id === pastMembership.id,
        );
        expect(foundActiveMembership).toBeUndefined(); // Must be excluded from active filter!
      }
    });

    test("should exclude memberships of archived members (inner join gate)", async () => {
      // 1. Seed an archived member
      const [deletedMember] = await connection
        .insert(members)
        .values({
          gymId,
          name: "Deleted Member",
          phoneNumber: "+251911999999",
          isDeleted: true,
        })
        .returning();

      // 2. Create membership for deleted member
      const [membershipForDeleted] = await connection
        .insert(memberships)
        .values({
          gymId,
          memberId: deletedMember.id,
          planId: planId,
          startDate: new Date(),
          endDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
          status: "active",
        })
        .returning();

      // 3. getMembershipById should return 404 because user is soft-deleted!
      const singleResult = await membershipService.getMembershipById(
        gymId,
        membershipForDeleted.id,
      );
      expect(singleResult.ok).toBe(false);
      if (!singleResult.ok) {
        expect(singleResult.status).toBe(404);
      }

      // 4. getAllMemberships should exclude membership of soft-deleted user!
      const listResult = await membershipService.getAllMemberships(
        gymId,
        1,
        50,
      );
      expect(listResult.ok).toBe(true);
      if (listResult.ok) {
        const found = listResult.data.find(
          (m) => m.id === membershipForDeleted.id,
        );
        expect(found).toBeUndefined();
      }
    });

    test("should preserve historical memberships and plan details when a plan is soft-deleted/retired", async () => {
      // 1. Create a special promo plan that will be retired
      const [promoPlan] = await connection
        .insert(membershipPlans)
        .values({
          gymId,
          name: "Summer Promo 2025",
          price: 1500,
          duration: 30,
        })
        .returning();

      // 2. Issue a membership under this plan
      const [promoMembership] = await connection
        .insert(memberships)
        .values({
          gymId,
          memberId: memberId,
          planId: promoPlan.id,
          startDate: new Date(),
          endDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
          status: "active",
        })
        .returning();

      // 3. Soft-delete the plan (retire it)
      await connection
        .update(membershipPlans)
        .set({ isDeleted: true })
        .where(eq(membershipPlans.id, promoPlan.id));

      // 4. getMembershipById should STILL succeed and preserve planName
      const singleResult = await membershipService.getMembershipById(
        gymId,
        promoMembership.id,
      );
      expect(singleResult.ok).toBe(true);
      if (singleResult.ok) {
        expect(singleResult.data.id).toBe(promoMembership.id);
        expect(singleResult.data.planName).toBe("Summer Promo 2025");
        expect(singleResult.data.planPrice).toBe(1500);
      }

      // 5. getAllMemberships should also STILL include this membership
      const listResult = await membershipService.getAllMemberships(
        gymId,
        1,
        50,
      );
      expect(listResult.ok).toBe(true);
      if (listResult.ok) {
        const found = listResult.data.find((m) => m.id === promoMembership.id);
        expect(found).toBeDefined();
        expect(found?.planName).toBe("Summer Promo 2025");
      }
    });
  });

  describe("getMembershipById", () => {
    test("should return single membership detail for valid ID", async () => {
      const allRes = await membershipService.getAllMemberships(gymId, 1, 1);
      expect(allRes.ok).toBe(true);

      if (allRes.ok && allRes.data.length > 0) {
        const targetId = allRes.data[0].id;
        const result = await membershipService.getMembershipById(
          gymId,
          targetId,
        );

        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.data.id).toBe(targetId);
          expect(result.data.memberName).toBe(allRes.data[0].memberName);
        }
      }
    });

    test("should fail with 404 NOT_FOUND for non-existent ID", async () => {
      const result = await membershipService.getMembershipById(
        gymId,
        "00000000-0000-0000-0000-000000000000",
      );

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(404);
      }
    });
  });

  describe("voidMembership", () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const sellRunningMembership = async (phoneNumber: string) => {
      const [member] = await connection
        .insert(members)
        .values({ gymId, name: "Void Member", phoneNumber })
        .returning();
      const [sale] = await connection
        .insert(memberships)
        .values({
          gymId,
          memberId: member.id,
          planId,
          startDate: new Date(Date.now() - 5 * DAY_MS),
          endDate: new Date(Date.now() + 25 * DAY_MS),
        })
        .returning();
      return sale;
    };

    test("records who voided the sale, when and why", async () => {
      const sale = await sellRunningMembership("+251911000301");
      const now = new Date();

      const result = await membershipService.voidMembership(
        gymId,
        sale.id,
        staffId,
        "Sold to the wrong member",
        now,
      );

      expect(result.ok).toBe(true);
      const detail = await membershipService.getMembershipById(gymId, sale.id);
      expect(detail.ok).toBe(true);
      if (!detail.ok) return;
      expect(detail.data).toMatchObject({
        status: "voided",
        voidedBy: staffId,
        voidReason: "Sold to the wrong member",
      });
      // Bun's toMatchObject skips Date values, so the time is checked on its own.
      expect(detail.data.voidedAt).toEqual(now);
    });

    test("keeps the voided sale in the list under the voided filter", async () => {
      const sale = await sellRunningMembership("+251911000302");
      await membershipService.voidMembership(gymId, sale.id, staffId, "Typo");

      const list = await membershipService.getAllMemberships(
        gymId,
        1,
        100,
        "voided",
      );

      expect(list.ok).toBe(true);
      if (!list.ok) return;
      expect(list.data.map((m) => m.id)).toContain(sale.id);
    });

    test("refuses a second void with 409 and keeps the first reason", async () => {
      const sale = await sellRunningMembership("+251911000303");
      await membershipService.voidMembership(gymId, sale.id, staffId, "First");

      const second = await membershipService.voidMembership(
        gymId,
        sale.id,
        staffId,
        "Second",
      );

      expect(second.ok).toBe(false);
      if (second.ok) return;
      expect(second.status).toBe(409);
      expect(second.error.code).toBe("ALREADY_VOIDED");
      const detail = await membershipService.getMembershipById(gymId, sale.id);
      expect(detail.ok && detail.data.voidReason).toBe("First");
    });

    test("lets only one of two voids at the same moment win", async () => {
      const sale = await sellRunningMembership("+251911000304");

      const results = await Promise.all([
        membershipService.voidMembership(gymId, sale.id, staffId, "Phone"),
        membershipService.voidMembership(gymId, sale.id, staffId, "Laptop"),
      ]);

      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => r.status === 409)).toHaveLength(1);
    });

    test("returns 404 for a membership that does not exist", async () => {
      const result = await membershipService.voidMembership(
        gymId,
        crypto.randomUUID(),
        staffId,
        "Missing",
      );

      expect(result.status).toBe(404);
    });

    test("a voided sale no longer counts, so the next sale starts now", async () => {
      const sale = await sellRunningMembership("+251911000305");
      await membershipService.voidMembership(
        gymId,
        sale.id,
        staffId,
        "Wrong plan",
      );

      const before = Date.now();
      const resale = await membershipService.purchaseMembership(
        gymId,
        staffId,
        sale.memberId,
        planId,
        { paymentMethod: "cash" },
        crypto.randomUUID(),
      );

      expect(resale.ok).toBe(true);
      if (!resale.ok) return;
      const startedAt = resale.data.membership.startDate.getTime();
      expect(startedAt).toBeGreaterThanOrEqual(before);
      expect(startedAt).toBeLessThan(sale.endDate.getTime());
    });

    describe("closing the gap behind a voided plan", () => {
      // Lays plans back to back the way sales stack them, the first one
      // starting `startedDaysAgo` days ago.
      const stackPlans = async (
        phoneNumber: string,
        startedDaysAgo: number,
        lengthsInDays: number[],
      ) => {
        const [member] = await connection
          .insert(members)
          .values({ gymId, name: "Stacked Member", phoneNumber })
          .returning();
        const plans: (typeof memberships.$inferSelect)[] = [];
        let startDate = new Date(Date.now() - startedDaysAgo * DAY_MS);
        for (const days of lengthsInDays) {
          const endDate = membershipService.calculateMembershipEndDate(
            startDate,
            days,
          );
          const [plan] = await connection
            .insert(memberships)
            .values({ gymId, memberId: member.id, planId, startDate, endDate })
            .returning();
          plans.push(plan);
          startDate = endDate;
        }
        return plans;
      };
      const reload = async (id: string) => {
        const [row] = await connection
          .select()
          .from(memberships)
          .where(eq(memberships.id, id));
        return row;
      };
      // Bun's toMatchObject skips Date values, so dates are compared as numbers.
      const datesOf = (plan: typeof memberships.$inferSelect) => ({
        startDate: plan.startDate.getTime(),
        endDate: plan.endDate.getTime(),
      });
      const voidPlan = (id: string, now: Date = new Date()) =>
        membershipService.voidMembership(gymId, id, staffId, "Mistake", now);
      const sellTo = (targetMemberId: string) =>
        membershipService.purchaseMembership(
          gymId,
          staffId,
          targetMemberId,
          planId,
          { paymentMethod: "cash" },
          crypto.randomUUID(),
        );

      test("voiding the running plan moves the stacked ones to start now, each keeping its length", async () => {
        const [silver, gold, platinum] = await stackPlans(
          "+251911000306",
          5,
          [30, 30, 45],
        );
        const now = new Date();

        await voidPlan(silver.id, now);

        const movedGold = await reload(gold.id);
        const movedPlatinum = await reload(platinum.id);
        expect(movedGold.startDate).toEqual(now);
        expect(movedGold.endDate).toEqual(
          membershipService.calculateMembershipEndDate(now, 30),
        );
        expect(movedPlatinum.startDate).toEqual(movedGold.endDate);
        expect(movedPlatinum.endDate).toEqual(
          membershipService.calculateMembershipEndDate(movedGold.endDate, 45),
        );
      });

      test("voiding a stacked plan moves only the plans behind it into its slot", async () => {
        const [silver, gold, platinum, diamond] = await stackPlans(
          "+251911000307",
          5,
          [30, 30, 30, 45],
        );

        await voidPlan(platinum.id);

        expect(datesOf(await reload(silver.id))).toEqual(datesOf(silver));
        expect(datesOf(await reload(gold.id))).toEqual(datesOf(gold));
        expect(datesOf(await reload(diamond.id))).toEqual({
          startDate: platinum.startDate.getTime(),
          endDate: membershipService
            .calculateMembershipEndDate(platinum.startDate, 45)
            .getTime(),
        });
      });

      test("voiding the last plan in the stack moves nothing", async () => {
        const [, gold, platinum] = await stackPlans(
          "+251911000308",
          5,
          [30, 30, 30],
        );

        await voidPlan(platinum.id);

        expect(datesOf(await reload(gold.id))).toEqual(datesOf(gold));
      });

      test("voiding a plan that already ended moves nothing", async () => {
        const [bronze, silver, gold] = await stackPlans(
          "+251911000309",
          40,
          [30, 30, 30],
        );

        await voidPlan(bronze.id);

        expect(datesOf(await reload(silver.id))).toEqual(datesOf(silver));
        expect(datesOf(await reload(gold.id))).toEqual(datesOf(gold));
      });

      test("leaves other members' stacked plans alone", async () => {
        const [silver] = await stackPlans("+251911000310", 5, [30, 30]);
        const [, otherGold] = await stackPlans("+251911000311", 5, [30, 30]);

        await voidPlan(silver.id);

        expect(datesOf(await reload(otherGold.id))).toEqual(datesOf(otherGold));
      });

      test("a plan voided earlier is not pulled back into the stack", async () => {
        const [silver, gold, platinum] = await stackPlans(
          "+251911000312",
          5,
          [30, 30, 30],
        );
        await voidPlan(gold.id);
        const now = new Date();

        await voidPlan(silver.id, now);

        const voidedGold = await reload(gold.id);
        expect(voidedGold.status).toBe("voided");
        expect(datesOf(voidedGold)).toEqual(datesOf(gold));
        expect((await reload(platinum.id)).startDate).toEqual(now);
      });

      test("the next sale stacks on the moved plans, not on their old dates", async () => {
        const [silver, gold] = await stackPlans("+251911000313", 5, [30, 30]);
        await voidPlan(silver.id);

        const sale = await sellTo(silver.memberId);

        expect(sale.ok).toBe(true);
        if (!sale.ok) return;
        const movedGold = await reload(gold.id);
        expect(sale.data.membership.startDate).toEqual(movedGold.endDate);
      });

      test("a sale at the same moment as a void still lands back to back", async () => {
        const [silver] = await stackPlans("+251911000314", 5, [30, 30]);

        const [voided, sale] = await Promise.all([
          voidPlan(silver.id),
          sellTo(silver.memberId),
        ]);

        expect(voided.ok && sale.ok).toBe(true);
        const active = await connection
          .select()
          .from(memberships)
          .where(
            and(
              eq(memberships.memberId, silver.memberId),
              eq(memberships.status, "active"),
            ),
          )
          .orderBy(asc(memberships.startDate));
        expect(active).toHaveLength(2);
        expect(active[0].startDate.getTime()).toBeLessThanOrEqual(Date.now());
        expect(active[1].startDate).toEqual(active[0].endDate);
      });
    });
  });

  describe("sellMembership", () => {
    test("two sales at once for an expired member stack instead of overlapping", async () => {
      const dayMs = 24 * 60 * 60 * 1000;
      const [expiredMember] = await connection
        .insert(members)
        .values({ gymId, name: "Expired Member", phoneNumber: "+251911000099" })
        .returning();
      await connection.insert(memberships).values({
        gymId,
        memberId: expiredMember.id,
        planId,
        startDate: new Date(Date.now() - 40 * dayMs),
        endDate: new Date(Date.now() - 10 * dayMs),
      });
      const [plan] = await connection
        .select()
        .from(membershipPlans)
        .where(eq(membershipPlans.id, planId));

      // No active membership exists, so only the member lock can make the
      // second sale wait for the first.
      const sellOnce = () =>
        connection.transaction((tx) =>
          membershipService.sellMembership(
            tx,
            gymId,
            staffId,
            expiredMember.id,
            plan,
            {
              paymentMethod: "cash",
            },
            crypto.randomUUID(),
          ),
        );
      const sales = await Promise.all([sellOnce(), sellOnce()]);

      const [first, second] = sales
        .map((sale) => sale.membership)
        .sort((a, b) => a.startDate.getTime() - b.startDate.getTime());
      expect(second.startDate.getTime()).toBe(first.endDate.getTime());
      for (const sale of sales) {
        expect(sale.paymentRecord.amount).toBe(plan.price);
      }
    });
  });
});
