import { test, describe, expect, beforeAll, afterAll } from "bun:test";
import { eq } from "drizzle-orm";
import app from "../../app.ts";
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

describe("Membership API E2E Tests (/api/v1/membership)", () => {
  let gymId: string;
  let ownerId: string;
  let staffId: string;
  let memberId: string;
  let ownerToken: string;
  let staffToken: string;
  let unauthorizedToken: string; // Coach token
  let planId: string;
  let createdMembershipId: string;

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
    const [testGym] = await connection
      .insert(gyms)
      .values({
        name: "Membership E2E Gym",
        slug: "membership-e2e-gym-slug",
      })
      .returning();
    gymId = testGym.id;

    // 3. Seed Owner User + gymStaff badge + Session Token
    const [ownerUser] = await connection
      .insert(users)
      .values({
        name: "E2E Owner",
        phoneNumber: "+251911111111",
      })
      .returning();
    ownerId = ownerUser.id;

    await connection.insert(gymStaff).values({
      gymId,
      userId: ownerId,
      role: "owner",
      status: "active",
    });

    const [ownerSession] = await connection
      .insert(sessions)
      .values({
        id: crypto.randomUUID(),
        userId: ownerId,
        activeGymId: gymId,
        token: "e2e-owner-token-membership",
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      })
      .returning();
    ownerToken = ownerSession.token;

    // 4. Seed Staff User + gymStaff badge + Session Token
    const [staffUser] = await connection
      .insert(users)
      .values({
        name: "E2E Staff",
        phoneNumber: "+251922222222",
      })
      .returning();
    staffId = staffUser.id;

    await connection.insert(gymStaff).values({
      gymId,
      userId: staffId,
      role: "staff",
      status: "active",
    });

    const [staffSession] = await connection
      .insert(sessions)
      .values({
        id: crypto.randomUUID(),
        userId: staffId,
        activeGymId: gymId,
        token: "e2e-staff-token-membership",
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      })
      .returning();
    staffToken = staffSession.token;

    // 5. Seed Coach User (unauthorized role for membership CRUD) + badge + Session Token
    const [coachUser] = await connection
      .insert(users)
      .values({
        name: "E2E Coach Dawit",
        phoneNumber: "+251933333333",
      })
      .returning();

    await connection.insert(gymStaff).values({
      gymId,
      userId: coachUser.id,
      role: "coach",
      status: "active",
    });

    const [coachSession] = await connection
      .insert(sessions)
      .values({
        id: crypto.randomUUID(),
        userId: coachUser.id,
        activeGymId: gymId,
        token: "e2e-coach-token-membership",
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      })
      .returning();
    unauthorizedToken = coachSession.token;

    // 6. Seed CRM Member in members table
    const [memberUser] = await connection
      .insert(members)
      .values({
        gymId,
        name: "E2E Member",
        phoneNumber: "+251944444444",
      })
      .returning();
    memberId = memberUser.id;

    // 7. Seed Membership Plan
    const [testPlan] = await connection
      .insert(membershipPlans)
      .values({
        gymId,
        name: "Gold Monthly Pass",
        price: 3000,
        duration: 30,
      })
      .returning();
    planId = testPlan.id;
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

  describe("Authentication & Authorization Guardrails", () => {
    test("POST /api/v1/membership should return 401 UNAUTHORIZED if Authorization header is missing", async () => {
      const response = await app.request("/api/v1/membership", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ memberId, planId, paymentData: { paymentMethod: "cash" } }),
      });

      expect(response.status).toBe(401);
      const result = (await response.json()) as any;
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe("UN_AUTHORIZED");
    });

    test("POST /api/v1/membership should return 403 FORBIDDEN if requested by an unauthorized coach role", async () => {
      const response = await app.request("/api/v1/membership", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${unauthorizedToken}`,
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({ memberId, planId, paymentData: { paymentMethod: "cash" } }),
      });

      expect(response.status).toBe(403);
      const result = (await response.json()) as any;
      expect(result.ok).toBe(false);
    });
  });

  describe("Validation Errors", () => {
    test("POST /api/v1/membership should return 400 without an Idempotency-Key header", async () => {
      const response = await app.request("/api/v1/membership", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${staffToken}`,
        },
        body: JSON.stringify({
          memberId,
          planId,
          paymentData: { paymentMethod: "cash" },
        }),
      });

      expect(response.status).toBe(400);
      const result = (await response.json()) as any;
      expect(result.error.code).toBe("INPUT_VALIDATION_ERROR");
      const sold = await connection
        .select()
        .from(memberships)
        .where(eq(memberships.memberId, memberId));
      expect(sold).toHaveLength(0);
    });

    test("POST /api/v1/membership should return 400 BAD_REQUEST if body is missing required fields", async () => {
      const response = await app.request("/api/v1/membership", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${staffToken}`,
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({ memberId: "invalid-uuid" }),
      });

      expect(response.status).toBe(400);
      const result = (await response.json()) as any;
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe("INPUT_VALIDATION_ERROR");
    });

    test("GET /api/v1/membership should return 400 BAD_REQUEST if page query param is negative or zero", async () => {
      const response = await app.request("/api/v1/membership?page=0", {
        method: "GET",
        headers: { Authorization: `Bearer ${staffToken}` },
      });

      expect(response.status).toBe(400);
      const result = (await response.json()) as any;
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe("INPUT_VALIDATION_ERROR");
    });
  });

  describe("Successful Resource Lifecycle (CRUD)", () => {
    test("POST /api/v1/membership should reject a renewal without payment (400)", async () => {
      const response = await app.request("/api/v1/membership", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${ownerToken}`,
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({ memberId, planId }),
      });

      expect(response.status).toBe(400);
      const result = (await response.json()) as any;
      expect(result.error.code).toBe("INPUT_VALIDATION_ERROR");
    });

    test("POST /api/v1/membership should sell a membership and record its payment (201 CREATED)", async () => {
      const response = await app.request("/api/v1/membership", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${ownerToken}`,
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          memberId,
          planId,
          paymentData: { paymentMethod: "cash" },
        }),
      });

      expect(response.status).toBe(201);
      const result = (await response.json()) as any;
      expect(result.ok).toBe(true);
      expect(result.data.membership.memberId).toBe(memberId);
      expect(result.data.membership.planId).toBe(planId);
      expect(result.data.membership.status).toBe("active");

      const [payment] = await connection
        .select()
        .from(payments)
        .where(eq(payments.membershipId, result.data.membership.id));
      expect(payment.amount).toBe(3000);
      expect(payment.recordedBy).toBe(ownerId);

      createdMembershipId = result.data.membership.id;
    });

    test("GET /api/v1/membership should return paginated memberships list (200 OK)", async () => {
      const response = await app.request("/api/v1/membership?page=1&limit=10", {
        method: "GET",
        headers: { Authorization: `Bearer ${staffToken}` },
      });

      expect(response.status).toBe(200);
      const result = (await response.json()) as any;
      expect(result.ok).toBe(true);
      expect(result.data.length).toBeGreaterThanOrEqual(1);
      expect(result.data[0].memberName).toBe("E2E Member");
      expect(result.data[0].planName).toBe("Gold Monthly Pass");
      expect(result.pagination.totalMemberships).toBeGreaterThanOrEqual(1);
    });

    test("GET /api/v1/membership/:id should return details for created membership (200 OK)", async () => {
      const response = await app.request(
        `/api/v1/membership/${createdMembershipId}`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${staffToken}` },
        },
      );

      expect(response.status).toBe(200);
      const result = (await response.json()) as any;
      expect(result.ok).toBe(true);
      expect(result.data.id).toBe(createdMembershipId);
      expect(result.data.memberName).toBe("E2E Member");
    });

    test("GET /api/v1/membership/:id should return 404 NOT_FOUND for non-existent ID", async () => {
      const nonExistentId = "00000000-0000-0000-0000-000000000000";
      const response = await app.request(
        `/api/v1/membership/${nonExistentId}`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${staffToken}` },
        },
      );

      expect(response.status).toBe(404);
      const result = (await response.json()) as any;
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe("NOT_FOUND");
    });

    test("GET /api/v1/membership/:id should return 400 BAD_REQUEST for malformed non-UUID ID", async () => {
      const response = await app.request(
        `/api/v1/membership/not-a-valid-uuid`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${staffToken}` },
        },
      );

      expect(response.status).toBe(400);
      const result = (await response.json()) as any;
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe("BAD_REQUEST");
    });

    const voidRequest = (token: string, body?: object) =>
      app.request(`/api/v1/membership/${createdMembershipId}/void`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: body && JSON.stringify(body),
      });

    test("PATCH /api/v1/membership/:id/void should refuse staff with 403", async () => {
      const response = await voidRequest(staffToken, {
        voidReason: "Sold to the wrong member",
      });

      expect(response.status).toBe(403);
      const result = (await response.json()) as any;
      expect(result.error.code).toBe("FORBIDDEN");
    });

    test("PATCH /api/v1/membership/:id/void should require a reason (400)", async () => {
      const response = await voidRequest(ownerToken, { voidReason: "   " });

      expect(response.status).toBe(400);
      const result = (await response.json()) as any;
      expect(result.error.code).toBe("INPUT_VALIDATION_ERROR");
    });

    test("PATCH /api/v1/membership/:id/void should let the owner void a sale (200)", async () => {
      const response = await voidRequest(ownerToken, {
        voidReason: "Sold to the wrong member",
      });

      expect(response.status).toBe(200);
      const result = (await response.json()) as any;
      expect(result.data.status).toBe("voided");
      expect(result.data.voidReason).toBe("Sold to the wrong member");
    });

    test("PATCH /api/v1/membership/:id/void should refuse a second void with 409", async () => {
      const response = await voidRequest(ownerToken, { voidReason: "Again" });

      expect(response.status).toBe(409);
      const result = (await response.json()) as any;
      expect(result.error.code).toBe("ALREADY_VOIDED");
    });
  });
});
