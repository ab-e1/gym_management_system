import { describe, test, expect, beforeAll, afterAll, spyOn } from "bun:test";
import { eq } from "drizzle-orm";
import { connection } from "../../config/connection.ts";
import { enrollment } from "../../services/enrollment.service.ts";
import * as paymentModule from "../../services/payment.service.ts";
import {
  gyms,
  gymStaff,
  members,
  membershipPlans,
  memberships,
  payments,
  users,
} from "../../db/schema.ts";

describe("integration test for the enrollment service", async () => {
  let planId: string;
  let gymId: string;
  let staffId: string;
  let firstMemberId: string;
  const invalidId = "123e4567-e89b-12d3-a456-426614174000";

  beforeAll(async () => {
    await connection.delete(payments);
    await connection.delete(memberships);
    await connection.delete(membershipPlans);
    await connection.delete(members);
    await connection.delete(gymStaff);
    await connection.delete(users);
    await connection.delete(gyms);

    const [testGym] = await connection
      .insert(gyms)
      .values({
        name: "tolosa gym",
        slug: "toloda-test-gym",
      })
      .returning();
    gymId = testGym.id;

    const [testStaff] = await connection
      .insert(users)
      .values({
        name: "tolosa staff",
        phoneNumber: "+251911998877",
        email: "staff@tolosa.com",
      })
      .returning();
    staffId = testStaff.id;

    await connection.insert(gymStaff).values({
      gymId,
      userId: staffId,
      role: "staff",
      status: "active",
    });

    const [firstMember] = await connection
      .insert(members)
      .values({
        gymId: gymId,
        name: "tolosa's first member",
        phoneNumber: "+251922334455",
        email: "tolosa@email.com",
      })
      .returning();
    firstMemberId = firstMember.id;

    const [testPlan] = await connection
      .insert(membershipPlans)
      .values({
        gymId: gymId,
        name: "tolosa's test membership plan",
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
    await connection.delete(gymStaff);
    await connection.delete(users);
    await connection.delete(gyms);
  });

  test("should refuse a current member with 409 ALREADY_A_MEMBER, naming who owns the phone", async () => {
    const result = await enrollment(
      `${gymId}`,
      `${staffId}`,
      `${planId}`,
      {
        name: "nomasar",
        phoneNumber: "+251922334455",
        email: "other@email.com",
      },
      { paymentMethod: "cash" },
      crypto.randomUUID(),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(409);
      expect(result.error.code).toBe("ALREADY_A_MEMBER");
      expect(result.error).toMatchObject({
        details: { memberId: firstMemberId, name: "tolosa's first member" },
      });
    }

    // Nothing was sold to the phone's owner.
    const sold = await connection
      .select()
      .from(memberships)
      .where(eq(memberships.memberId, firstMemberId));
    expect(sold).toHaveLength(0);
  });

  test("should refuse a member whose membership expired: they renew through purchase", async () => {
    const [lapsed] = await connection
      .insert(members)
      .values({ gymId, name: "Lapsed Member", phoneNumber: "+251915000333" })
      .returning();
    const lastMonth = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    await connection.insert(memberships).values({
      gymId,
      memberId: lapsed.id,
      planId,
      startDate: lastMonth,
      endDate: new Date(Date.now() - 24 * 60 * 60 * 1000),
      status: "expired",
    });

    const result = await enrollment(
      gymId,
      staffId,
      planId,
      { name: "Lapsed Member", phoneNumber: "+251915000333" },
      { paymentMethod: "cash" },
      crypto.randomUUID(),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("ALREADY_A_MEMBER");
      expect(result.error).toMatchObject({ details: { memberId: lapsed.id } });
    }
    const sold = await connection
      .select()
      .from(memberships)
      .where(eq(memberships.memberId, lapsed.id));
    expect(sold).toHaveLength(1);
  });

  test("test should create a member, membership, and payment if there is no duplicate", async () => {
    const result = await enrollment(
      `${gymId}`,
      `${staffId}`,
      `${planId}`,
      { name: "toloasadjb", phoneNumber: "+251943223344" },
      {
        paymentMethod: "telebirr",
        referenceCode: "FT2610A87B92",
      },
      crypto.randomUUID(),
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.outcome).toBe("new");
      expect(result.data.member.phoneNumber).toBe("+251943223344");
      expect(result.data.membership.planId).toBe(planId);
      expect(result.data.membership.status).toBe("active");
      const endDateObj = new Date(result.data.membership.endDate);
      expect(endDateObj.getHours()).toBe(23);
      expect(endDateObj.getMinutes()).toBe(59);
      expect(endDateObj.getSeconds()).toBe(59);
      expect(result.data.payment.amount).toBe(2500);
      expect(result.data.payment.paymentMethod).toBe("telebirr");
      expect(result.data.payment.referenceCode).toBe(
        "FT2610A87B92",
      );
      expect(result.data.payment.recordedBy).toBe(staffId);
    }
  });

  test("test should fail if the email a user registers is not unique or has been used before", async () => {
    const result = await enrollment(
      `${gymId}`,
      `${staffId}`,
      `${planId}`,
      {
        name: "tolosas email",
        phoneNumber: "+251911776655",
        email: "tolosa@email.com",
      },
      { paymentMethod: "cash" },
      crypto.randomUUID(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("CONFLICT");
    }
  });

  test("test should fail if there is no membership plan that is not soft deleted with the provided id", async () => {
    const result = await enrollment(
      `${gymId}`,
      `${staffId}`,
      `${invalidId}`,
      {
        name: "tolosas email",
        phoneNumber: "+251912996655",
        email: "tolosagonechild@email.com",
      },
      { paymentMethod: "cash" },
      crypto.randomUUID(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result?.error.code).toBe("NOT_FOUND");
    }

    // The plan is checked before the member is written, so nobody is left behind.
    const [member] = await connection
      .select()
      .from(members)
      .where(eq(members.phoneNumber, "+251912996655"));
    expect(member).toBeUndefined();
  });

  test("test should resurrect soft-deleted member and create membership + payment", async () => {
    const [softDeleted] = await connection
      .insert(members)
      .values({
        gymId,
        name: "Old Archived Member",
        phoneNumber: "+251918273645",
        email: "old.archived@gym.et",
        isDeleted: true,
        status: "inactive",
      })
      .returning();

    const result = await enrollment(
      gymId,
      staffId,
      planId,
      {
        name: "Old Member Returning",
        phoneNumber: "+251918273645",
      },
      { paymentMethod: "cash" },
      crypto.randomUUID(),
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.outcome).toBe("returned");
      expect(result.data.member.id).toBe(softDeleted.id);
      expect(result.data.member.isDeleted).toBe(false);
      expect(result.data.member.status).toBe("active");
      // The typed name replaces the old one; no email typed keeps the old email.
      expect(result.data.member.name).toBe("Old Member Returning");
      expect(result.data.member.email).toBe("old.archived@gym.et");
      expect(result.data.membership.memberId).toBe(softDeleted.id);
      expect(result.data.membership.status).toBe("active");
      expect(result.data.payment.amount).toBe(2500);
    }
  });

  test("should stack a returning member's new term after the days they already paid for", async () => {
    const [archived] = await connection
      .insert(members)
      .values({
        gymId,
        name: "Archived With Days Left",
        phoneNumber: "+251917000111",
        isDeleted: true,
      })
      .returning();

    // Archiving does not cancel memberships: 19 paid days are still left.
    const paidUntil = new Date(Date.now() + 19 * 24 * 60 * 60 * 1000);
    await connection.insert(memberships).values({
      gymId,
      memberId: archived.id,
      planId,
      startDate: new Date(),
      endDate: paidUntil,
      status: "active",
    });

    const result = await enrollment(
      gymId,
      staffId,
      planId,
      { name: "Archived With Days Left", phoneNumber: "+251917000111" },
      { paymentMethod: "cash" },
      crypto.randomUUID(),
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(new Date(result.data.membership.startDate).getTime()).toBe(
        paidUntil.getTime(),
      );
    }
  });

  test("should roll back the member and membership if recording the payment fails", async () => {
    // recordPayment can't fail in real use, so force it to.
    const paymentSpy = spyOn(
      paymentModule,
      "recordPayment",
    ).mockResolvedValueOnce({
      ok: false as const,
      error: { code: "NOT_FOUND", message: "forced failure" },
      status: 404,
    });

    try {
      await expect(
        enrollment(
          gymId,
          staffId,
          planId,
          { name: "Rolled Back Member", phoneNumber: "+251916000222" },
          { paymentMethod: "cash" },
          crypto.randomUUID(),
        ),
      ).rejects.toThrow("Recording the sale payment failed");

      // Nothing from the failed enrollment was saved.
      const [member] = await connection
        .select()
        .from(members)
        .where(eq(members.phoneNumber, "+251916000222"));
      expect(member).toBeUndefined();
    } finally {
      paymentSpy.mockRestore();
    }
  });

  test("test should fail with 403 MEMBER_BANNED if the member attempting enrollment is banned", async () => {
    await connection.insert(members).values({
      gymId,
      name: "Banned Member Trying Enrollment",
      phoneNumber: "+251988776655",
      status: "banned",
    });

    const result = await enrollment(
      gymId,
      staffId,
      planId,
      {
        name: "Banned Member",
        phoneNumber: "+251988776655",
      },
      { paymentMethod: "cash" },
      crypto.randomUUID(),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.error.code).toBe("MEMBER_BANNED");
    }
  });

  test("should refuse a banned member even when archived", async () => {
    await connection.insert(members).values({
      gymId,
      name: "Banned And Archived",
      phoneNumber: "+251914000444",
      status: "banned",
      isDeleted: true,
    });

    const result = await enrollment(
      gymId,
      staffId,
      planId,
      { name: "Banned And Archived", phoneNumber: "+251914000444" },
      { paymentMethod: "cash" },
      crypto.randomUUID(),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("MEMBER_BANNED");
    }
    const [stillBanned] = await connection
      .select()
      .from(members)
      .where(eq(members.phoneNumber, "+251914000444"));
    expect(stillBanned.status).toBe("banned");
    expect(stillBanned.isDeleted).toBe(true);
  });

  test("should let a returning member keep their own email", async () => {
    await connection.insert(members).values({
      gymId,
      name: "Returning With Own Email",
      phoneNumber: "+251913000555",
      email: "own.email@gym.et",
      isDeleted: true,
    });

    const result = await enrollment(
      gymId,
      staffId,
      planId,
      {
        name: "Returning With Own Email",
        phoneNumber: "+251913000555",
        email: "own.email@gym.et",
      },
      { paymentMethod: "cash" },
      crypto.randomUUID(),
    );

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.outcome).toBe("returned");
      expect(result.data.member.email).toBe("own.email@gym.et");
    }
  });

  test("test should fail with 409 CONFLICT if resurrecting soft-deleted member with email used by another user", async () => {
    // Insert a soft deleted member
    await connection.insert(members).values({
      gymId,
      name: "Soft Deleted With Separate Email",
      phoneNumber: "+251977112233",
      email: "original.resurrect@gym.et",
      isDeleted: true,
      status: "inactive",
    });

    // Attempt resurrection with email "tolosa@email.com" (which already belongs to tolosa's first member)
    const result = await enrollment(
      gymId,
      staffId,
      planId,
      {
        name: "Resurrected Member With Colliding Email",
        phoneNumber: "+251977112233",
        email: "tolosa@email.com",
      },
      { paymentMethod: "cash" },
      crypto.randomUUID(),
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(409);
      expect(result.error.code).toBe("CONFLICT");
      expect(result.error.message).toBe(
        "email is already in use by another person",
      );
    }
  });

  test("a retried enrollment returns the first sale instead of ALREADY_A_MEMBER", async () => {
    const key = crypto.randomUUID();
    const enroll = () =>
      enrollment(
        gymId,
        staffId,
        planId,
        { name: "Lost Response", phoneNumber: "+251912000601" },
        { paymentMethod: "cash" },
        key,
      );

    const first = await enroll();
    // The response was lost; the desk sends the same request again.
    const retry = await enroll();

    expect(first.ok && retry.ok).toBe(true);
    if (!first.ok || !retry.ok) return;
    expect(first.status).toBe(201);
    expect(retry.status).toBe(200);
    expect(retry.data.outcome).toBe("already_recorded");
    expect(retry.data.member.id).toBe(first.data.member.id);
    expect(retry.data.payment.id).toBe(first.data.payment.id);
    const sold = await connection
      .select()
      .from(memberships)
      .where(eq(memberships.memberId, first.data.member.id));
    expect(sold).toHaveLength(1);
  });

  test("a key already used for another phone is refused, and nobody is created", async () => {
    const key = crypto.randomUUID();
    await enrollment(
      gymId,
      staffId,
      planId,
      { name: "First Key User", phoneNumber: "+251912000602" },
      { paymentMethod: "cash" },
      key,
    );

    const result = await enrollment(
      gymId,
      staffId,
      planId,
      { name: "Second Key User", phoneNumber: "+251912000603" },
      { paymentMethod: "cash" },
      key,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(409);
      expect(result.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    }
    const [created] = await connection
      .select()
      .from(members)
      .where(eq(members.phoneNumber, "+251912000603"));
    expect(created).toBeUndefined();
  });
});
