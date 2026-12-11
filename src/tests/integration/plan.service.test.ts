import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import * as planSevices from "../../services/plan.service.ts";
import { connection } from "../../config/connection.ts";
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
import { eq, and } from "drizzle-orm";

describe("plan service integration tests", () => {
  let createdPlanId: string;
  let gymTest: any;
  let gymId: string;

  beforeAll(async () => {
    await connection.delete(payments);
    await connection.delete(memberships);
    await connection.delete(membershipPlans);
    await connection.delete(members);
    await connection.delete(sessions);
    await connection.delete(gymStaff);
    await connection.delete(users);
    await connection.delete(gyms);

    [gymTest] = await connection
      .insert(gyms)
      .values({
        name: "gym one test",
        slug: "gym_one_test_1",
      })
      .returning();

    gymId = gymTest.id;
  });

  //`${gymId}`
  test("plan should be created with valid data", async () => {
    const result = await planSevices.createPlan(`${gymId}`, {
      name: "basic membership",
      price: 2500,
      duration: 30,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data?.name).toBe("basic membership");
      expect(result.data.id).toBeDefined();
      createdPlanId = result.data.id;
    }
  });
  test("plan should get a plan with valid data", async () => {
    const result = await planSevices.getPlanById(`${gymId}`, createdPlanId);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data?.id).toBe(createdPlanId);
    }
  });
  test("plan should fail with invalid id", async () => {
    const result = await planSevices.getPlanById(
      `${gymId}`,
      "00000000-0000-0000-0000-000000000000",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(404);
    }
  });

  test("plan should get updated with a valid id prvided", async () => {
    const result = await planSevices.updatePlan(`${gymId}`, createdPlanId, {
      name: "gold membership",
      price: 3000,
    });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.status).toBe(200);
      expect(result.data?.name).toBe("gold membership");
      expect(result.data?.price).toBe(3000);
    }
  });

  test("plan should fail to when provided with invalid id", async () => {
    const result = await planSevices.updatePlan(
      `${gymId}`,
      "00000000-0000-0000-0000-000000000000",
      {
        name: "gotora membership",
        price: 1000,
      },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(404);
    }
  });
  test("plan should get all data", async () => {
    const result = await planSevices.getAllPlans(`${gymId}`);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.status).toBe(200);
    }
  });

  //new feature with tdd

  test("plan should fail to create if a duplicate name exists", async () => {
    await planSevices.createPlan(`${gymId}`, {
      name: "test duplicate",
      price: 3000,
      duration: 30,
    });
    const result = await planSevices.createPlan(`${gymId}`, {
      name: "test duplicate",
      price: 3000,
      duration: 30,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("CONFLICT");
      expect(result.status).toBe(409);
    }
  });

  test("archiving a plan keeps the row and marks it archived", async () => {
    const result = await planSevices.archivePlan(`${gymId}`, createdPlanId);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.status).toBe(200);
    }

    // Verify row still physically exists in database with isDeleted = true
    const [rawPlan] = await connection
      .select()
      .from(membershipPlans)
      .where(
        and(
          eq(membershipPlans.id, createdPlanId),
          eq(membershipPlans.gymId, gymId),
        ),
      );

    expect(rawPlan).toBeDefined();
    expect((rawPlan as any).isDeleted).toBe(true);
  });

  test("soft-deleted plan should return 404 when requested via getPlanById", async () => {
    const result = await planSevices.getPlanById(`${gymId}`, createdPlanId);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(404);
      expect(result.error.code).toBe("NOT_FOUND");
    }
  });

  test("soft-deleted plan should be excluded from getAllPlans", async () => {
    const result = await planSevices.getAllPlans(`${gymId}`);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const found = result.data.some((p: any) => p.id === createdPlanId);
      expect(found).toBe(false);
    }
  });

  test("archiving an archived plan again keeps it archived, so a retried request is safe", async () => {
    const retry = await planSevices.archivePlan(`${gymId}`, createdPlanId);
    expect(retry.ok).toBe(true);

    const [rawPlan] = await connection
      .select({ isDeleted: membershipPlans.isDeleted })
      .from(membershipPlans)
      .where(eq(membershipPlans.id, createdPlanId));
    expect(rawPlan.isDeleted).toBe(true);
  });

  test("restoring an archived plan makes it sellable again", async () => {
    const result = await planSevices.restorePlan(`${gymId}`, createdPlanId);
    expect(result).toEqual({
      ok: true,
      data: { message: "membership plan is restored successfully" },
      status: 200,
    });

    const getResult = await planSevices.getPlanById(`${gymId}`, createdPlanId);
    expect(getResult.ok).toBe(true);
  });

  test("restoring a plan from another gym fails with 404 and leaves it untouched", async () => {
    const [otherGym] = await connection
      .insert(gyms)
      .values({ name: "Other Plan Gym", slug: "other-plan-gym" })
      .returning();
    await planSevices.archivePlan(`${gymId}`, createdPlanId);

    const result = await planSevices.restorePlan(otherGym.id, createdPlanId);
    expect(result).toMatchObject({ ok: false, status: 404, error: { code: "NOT_FOUND" } });

    const [rawPlan] = await connection
      .select({ isDeleted: membershipPlans.isDeleted })
      .from(membershipPlans)
      .where(eq(membershipPlans.id, createdPlanId));
    expect(rawPlan.isDeleted).toBe(true);

    await planSevices.restorePlan(`${gymId}`, createdPlanId);
  });

  test("soft-deleting a plan with an active membership reference should succeed without FK violation", async () => {
    // 1. Create a member in the gym
    const [member] = await connection
      .insert(members)
      .values({
        gymId,
        name: "FK Test Member",
        phoneNumber: "+251977112233",
        status: "active",
      })
      .returning();

    // 2. Create a plan
    const planRes = await planSevices.createPlan(`${gymId}`, {
      name: "FK Protected Plan",
      price: 1500,
      duration: 30,
    });
    expect(planRes.ok).toBe(true);
    const planId = (planRes as any).data.id;

    // 3. Create a membership referencing this plan
    await connection.insert(memberships).values({
      memberId: member.id,
      gymId: `${gymId}`,
      planId: planId,
      startDate: new Date(),
      endDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      status: "active",
    });

    // 4. Delete the plan - with soft delete, this succeeds! With hard delete, Postgres throws 23503 FK violation.
    const deleteRes = await planSevices.archivePlan(`${gymId}`, planId);
    expect(deleteRes.ok).toBe(true);
    if (deleteRes.ok) {
      expect(deleteRes.status).toBe(200);
    }

    const [persistedPlan] = await connection
      .select()
      .from(membershipPlans)
      .where(
        and(eq(membershipPlans.id, planId), eq(membershipPlans.gymId, gymId)),
      );

    expect(persistedPlan).toBeDefined();
    expect((persistedPlan as any).isDeleted).toBe(true);
  });

  test("archiving or restoring an unknown plan fails with 404", async () => {
    const unknownId = "00000000-0000-0000-0000-000000000000";

    const archive = await planSevices.archivePlan(`${gymId}`, unknownId);
    const restore = await planSevices.restorePlan(`${gymId}`, unknownId);

    expect(archive).toMatchObject({ ok: false, status: 404, error: { code: "NOT_FOUND" } });
    expect(restore).toMatchObject({ ok: false, status: 404, error: { code: "NOT_FOUND" } });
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
});
