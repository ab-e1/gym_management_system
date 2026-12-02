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

describe("Enrollment API E2E Tests (/api/v1/enrollment)", () => {
  let gymId: string;
  let ownerId: string;
  let staffId: string;
  let ownerToken: string;
  let staffToken: string;
  let unauthorizedToken: string; // Coach token
  let planId: string;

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
        name: "Enrollment E2E Gym",
        slug: "enrollment-e2e-gym-slug",
      })
      .returning();
    gymId = testGym.id;

    // 3. Seed Owner User + gymStaff badge + Session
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
        token: "e2e-owner-token-enrollment",
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      })
      .returning();
    ownerToken = ownerSession.token;

    // 4. Seed Staff User + gymStaff badge + Session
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
        token: "e2e-staff-token-enrollment",
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      })
      .returning();
    staffToken = staffSession.token;

    // 5. Seed Coach User (unauthorized role for enrollment) + gymStaff badge + Session
    const [coachUser] = await connection
      .insert(users)
      .values({
        name: "E2E Coach",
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
        token: "e2e-coach-token-enrollment",
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
      })
      .returning();
    unauthorizedToken = coachSession.token;

    // 6. Seed Existing Member in members table (Customer CRM)
    await connection.insert(members).values({
      gymId,
      name: "Existing Member",
      phoneNumber: "+251933333333",
    });

    // 7. Seed active Membership Plan
    const [testPlan] = await connection
      .insert(membershipPlans)
      .values({
        gymId,
        name: "Monthly Standard Plan",
        duration: 30,
        price: 2500,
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
    test("POST /api/v1/enrollment should return 401 UNAUTHORIZED if Authorization header is missing", async () => {
      const response = await app.request("/api/v1/enrollment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          planId,
          userData: { name: "Test Member", phoneNumber: "0911555555" },
          paymentData: { paymentMethod: "cash" },
        }),
      });

      expect(response.status).toBe(401);
      const unauthorizedResponseBody = (await response.json()) as any;
      expect(unauthorizedResponseBody.ok).toBe(false);
      expect(unauthorizedResponseBody.error.code).toBe("UN_AUTHORIZED");
    });

    test("POST /api/v1/enrollment should return 403 FORBIDDEN if requested by an unauthorized coach role", async () => {
      const response = await app.request("/api/v1/enrollment", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${unauthorizedToken}`,
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          planId,
          userData: { name: "Test Member", phoneNumber: "0911555555" },
          paymentData: { paymentMethod: "cash" },
        }),
      });

      expect(response.status).toBe(403);
      const forbiddenResponseBody = (await response.json()) as any;
      expect(forbiddenResponseBody.ok).toBe(false);
    });
  });

  describe("Validation Errors", () => {
    const enrollWithKey = (headers: Record<string, string>, phoneNumber: string) =>
      app.request("/api/v1/enrollment", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${staffToken}`,
          ...headers,
        },
        body: JSON.stringify({
          planId,
          userData: { name: "Key Check", phoneNumber },
          paymentData: { paymentMethod: "cash" },
        }),
      });

    test("POST /api/v1/enrollment should return 400 without an Idempotency-Key header, and create nobody", async () => {
      const response = await enrollWithKey({}, "+251912000701");

      expect(response.status).toBe(400);
      const body = (await response.json()) as any;
      expect(body.error.code).toBe("INPUT_VALIDATION_ERROR");
      const [created] = await connection
        .select()
        .from(members)
        .where(eq(members.phoneNumber, "+251912000701"));
      expect(created).toBeUndefined();
    });

    test("POST /api/v1/enrollment should return 400 when the Idempotency-Key is not a UUID", async () => {
      const response = await enrollWithKey(
        { "Idempotency-Key": "click-1" },
        "+251912000702",
      );

      expect(response.status).toBe(400);
    });

    test("POST /api/v1/enrollment retried with the same Idempotency-Key returns the first sale (200)", async () => {
      const headers = { "Idempotency-Key": crypto.randomUUID() };

      const first = await enrollWithKey(headers, "+251912000703");
      const retry = await enrollWithKey(headers, "+251912000703");

      expect(first.status).toBe(201);
      expect(retry.status).toBe(200);
      const firstBody = (await first.json()) as any;
      const retryBody = (await retry.json()) as any;
      expect(retryBody.data.outcome).toBe("already_recorded");
      expect(retryBody.data.payment.id).toBe(firstBody.data.payment.id);
    });

    test("POST /api/v1/enrollment should return 400 if body is empty", async () => {
      const response = await app.request("/api/v1/enrollment", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${staffToken}`,
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({}),
      });

      expect(response.status).toBe(400);
      const emptyPayloadError = (await response.json()) as any;
      expect(emptyPayloadError.ok).toBe(false);
      expect(emptyPayloadError.error.code).toBe("INPUT_VALIDATION_ERROR");
    });

    test("POST /api/v1/enrollment should return 400 if planId is not a valid UUID", async () => {
      const response = await app.request("/api/v1/enrollment", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${staffToken}`,
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          planId: "not-a-valid-uuid",
          userData: { name: "Valid Name", phoneNumber: "0911555555" },
          paymentData: { paymentMethod: "cash" },
        }),
      });

      expect(response.status).toBe(400);
      const invalidUuidError = (await response.json()) as any;
      expect(invalidUuidError.ok).toBe(false);
      expect(invalidUuidError.error.code).toBe("INPUT_VALIDATION_ERROR");
    });

    test("POST /api/v1/enrollment should return 400 if phoneNumber is invalid", async () => {
      const response = await app.request("/api/v1/enrollment", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${staffToken}`,
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          planId,
          userData: { name: "Valid Name", phoneNumber: "123456" },
          paymentData: { paymentMethod: "cash" },
        }),
      });

      expect(response.status).toBe(400);
      const invalidPhoneError = (await response.json()) as any;
      expect(invalidPhoneError.ok).toBe(false);
      expect(invalidPhoneError.error.code).toBe("INPUT_VALIDATION_ERROR");
    });

    test("POST /api/v1/enrollment should return 400 if paymentMethod is unsupported", async () => {
      const response = await app.request("/api/v1/enrollment", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${staffToken}`,
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          planId,
          userData: { name: "Valid Name", phoneNumber: "0911555555" },
          paymentData: { paymentMethod: "bitcoin" },
        }),
      });

      expect(response.status).toBe(400);
      const unsupportedPaymentError = (await response.json()) as any;
      expect(unsupportedPaymentError.ok).toBe(false);
      expect(unsupportedPaymentError.error.code).toBe("INPUT_VALIDATION_ERROR");
    });
  });

  describe("Business Logic & Conflict Handlers", () => {
    test("POST /api/v1/enrollment should return 404 NOT_FOUND for non-existent plan UUID", async () => {
      const response = await app.request("/api/v1/enrollment", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${staffToken}`,
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          planId: "00000000-0000-0000-0000-000000000000",
          userData: { name: "Abebe Bikila", phoneNumber: "0911555555" },
          paymentData: { paymentMethod: "cash" },
        }),
      });

      expect(response.status).toBe(404);
      const planNotFoundError = (await response.json()) as any;
      expect(planNotFoundError.ok).toBe(false);
      expect(planNotFoundError.error.code).toBe("NOT_FOUND");
    });

    test("POST /api/v1/enrollment should return 409 ALREADY_A_MEMBER with the owner's name if phoneNumber belongs to an existing member", async () => {
      const response = await app.request("/api/v1/enrollment", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${staffToken}`,
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          planId,
          userData: {
            name: "Duplicate Phone Member",
            phoneNumber: "0933333333",
          },
          paymentData: { paymentMethod: "cash" },
        }),
      });

      expect(response.status).toBe(409);
      const phoneConflictError = (await response.json()) as any;
      expect(phoneConflictError.ok).toBe(false);
      expect(phoneConflictError.error.code).toBe("ALREADY_A_MEMBER");
      // The desk sees whose phone it is, and can switch to renewing them.
      expect(phoneConflictError.error.details.name).toBe("Existing Member");
      expect(phoneConflictError.error.details.memberId).toBeString();
    });

    test("POST /api/v1/enrollment should treat emails that differ only in case as the same email", async () => {
      const enroll = (phoneNumber: string, email: string) =>
        app.request("/api/v1/enrollment", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${staffToken}`,
            "Idempotency-Key": crypto.randomUUID(),
          },
          body: JSON.stringify({
            planId,
            userData: { name: "Case Test", phoneNumber, email },
            paymentData: { paymentMethod: "cash" },
          }),
        });

      const first = await enroll("0911777001", "Case.Test@Gmail.com");
      expect(first.status).toBe(201);
      const firstBody = (await first.json()) as any;
      expect(firstBody.data.member.email).toBe("case.test@gmail.com");

      const second = await enroll("0911777002", "case.test@gmail.com");
      expect(second.status).toBe(409);
    });
  });

  describe("Successful Atomic Enrollment (201 CREATED)", () => {
    test("POST /api/v1/enrollment should atomically create member, membership, and payment (cash)", async () => {
      const response = await app.request("/api/v1/enrollment", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${staffToken}`,
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          planId,
          userData: {
            name: "Dawit Walk-In Member",
            phoneNumber: "0944444444",
            email: "dawit.walkin@example.com",
          },
          paymentData: {
            paymentMethod: "cash",
          },
        }),
      });

      expect(response.status).toBe(201);
      const cashEnrollmentResult = (await response.json()) as any;
      expect(cashEnrollmentResult.ok).toBe(true);
      expect(cashEnrollmentResult.data.member).toBeDefined();
      expect(cashEnrollmentResult.data.member.name).toBe(
        "Dawit Walk-In Member",
      );
      expect(cashEnrollmentResult.data.member.phoneNumber).toBe(
        "+251944444444",
      );

      expect(cashEnrollmentResult.data.membership).toBeDefined();
      expect(cashEnrollmentResult.data.membership.planId).toBe(planId);
      expect(cashEnrollmentResult.data.membership.status).toBe("active");

      expect(cashEnrollmentResult.data.payment).toBeDefined();
      expect(cashEnrollmentResult.data.payment.amount).toBe(2500); // Auto-filled from plan price!
      expect(cashEnrollmentResult.data.payment.paymentMethod).toBe(
        "cash",
      );
      expect(cashEnrollmentResult.data.payment.recordedBy).toBe(
        staffId,
      );
    });

    test("POST /api/v1/enrollment should succeed with digital payment (telebirr + referenceCode)", async () => {
      const response = await app.request("/api/v1/enrollment", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${ownerToken}`,
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          planId,
          userData: {
            name: "Marta Telebirr Member",
            phoneNumber: "0955555555",
          },
          paymentData: {
            paymentMethod: "telebirr",
            referenceCode: "FT2610A87B92",
          },
        }),
      });

      expect(response.status).toBe(201);
      const digitalEnrollmentResult = (await response.json()) as any;
      expect(digitalEnrollmentResult.ok).toBe(true);
      expect(digitalEnrollmentResult.data.member.phoneNumber).toBe(
        "+251955555555",
      );
      expect(
        digitalEnrollmentResult.data.payment.paymentMethod,
      ).toBe("telebirr");
      expect(
        digitalEnrollmentResult.data.payment.referenceCode,
      ).toBe("FT2610A87B92");
      expect(digitalEnrollmentResult.data.payment.recordedBy).toBe(
        ownerId,
      );
    });

    test("POST /api/v1/enrollment charges the plan price, ignoring an amount sent by the client", async () => {
      const response = await app.request("/api/v1/enrollment", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${ownerToken}`,
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          planId,
          userData: { name: "Price Check Member", phoneNumber: "0966666666" },
          paymentData: { paymentMethod: "cash", amount: 1 },
        }),
      });

      expect(response.status).toBe(201);
      const body = (await response.json()) as any;
      expect(body.data.payment.amount).toBe(2500);
    });
  });
});
