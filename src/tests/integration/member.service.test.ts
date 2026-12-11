import { describe, test, expect, beforeAll } from "bun:test";
import { eq } from "drizzle-orm";
import { connection } from "../../config/connection.ts";
import * as userService from "../../services/users/member.service.ts";
import {
  gyms,
  members,
  memberships,
  payments,
  membershipPlans,
} from "../../db/schema.ts";

describe("integration test for member services", () => {
  let primaryGymId: string;

  beforeAll(async () => {
    await connection.delete(payments);
    await connection.delete(memberships);
    await connection.delete(membershipPlans);
    await connection.delete(members);
    await connection.delete(gyms);

    const [primaryGym] = await connection
      .insert(gyms)
      .values({
        name: "Bole Branch Gym",
        slug: "bole_branch_gym",
      })
      .returning();

    primaryGymId = primaryGym.id;
  });

  test("creating member should pass when provided with valid data", async () => {
    const createResult = await userService.createMember(primaryGymId, {
      name: "Abebe Bikila",
      phoneNumber: "+251911223344",
      email: "abebe@gym.et",
    });

    expect(createResult.ok).toBe(true);
    expect(createResult.status).toBe(201);
    expect(createResult.data!.name).toBe("Abebe Bikila");
  });

  test("creating member should fail when given duplicate phone number in same gym", async () => {
    const duplicatePhoneResult = await userService.createMember(primaryGymId, {
      name: "Duplicate Phone Member",
      phoneNumber: "+251911223344",
      email: "different.email@gym.et",
    });

    expect(duplicatePhoneResult.ok).toBe(false);
    expect(duplicatePhoneResult.status).toBe(409);
    expect(duplicatePhoneResult.error!.code).toBe("CONFLICT");
  });

  test("creating member with same email in a DIFFERENT gym should pass (multi-tenant email isolation)", async () => {
    const [secondTenantGym] = await connection
      .insert(gyms)
      .values({
        name: "Kazanchis Branch Gym",
        slug: "kazanchis_branch_gym_email",
      })
      .returning();

    const crossGymMemberResult = await userService.createMember(
      secondTenantGym.id,
      {
        name: "Tenant Two Member",
        phoneNumber: "+251999887766",
        email: "abebe@gym.et",
      },
    );

    expect(crossGymMemberResult.ok).toBe(true);
    expect(crossGymMemberResult.status).toBe(201);
    expect(crossGymMemberResult.data!.gymId).toBe(secondTenantGym.id);
  });

  test("creating member with same phone number in a DIFFERENT gym should pass (multi-tenant phone isolation)", async () => {
    const [secondTenantGym] = await connection
      .insert(gyms)
      .values({
        name: "Piassa Branch Gym",
        slug: "piassa_branch_gym_phone",
      })
      .returning();

    const crossGymMemberResult = await userService.createMember(
      secondTenantGym.id,
      {
        name: "Tenant Two Phone Member",
        phoneNumber: "+251911223344", // Same phone as Bole Branch member
        email: "piassa.member@gym.et",
      },
    );

    expect(crossGymMemberResult.ok).toBe(true);
    expect(crossGymMemberResult.status).toBe(201);
    expect(crossGymMemberResult.data!.gymId).toBe(secondTenantGym.id);
  });

  test("creating member should resurrect a soft-deleted member and set isDeleted to false", async () => {
    const [softDeletedMember] = await connection
      .insert(members)
      .values({
        gymId: primaryGymId,
        name: "Kenenisa Archived",
        phoneNumber: "+251911998877",
        isDeleted: true,
        status: "inactive",
      })
      .returning();

    const resurrectResult = await userService.createMember(primaryGymId, {
      name: "Kenenisa Bekele",
      phoneNumber: "+251911998877",
      email: "kenenisa@gym.et",
    });

    expect(resurrectResult.ok).toBe(true);
    if (resurrectResult.ok) {
      expect(resurrectResult.data!.id).toBe(softDeletedMember.id);
      expect(resurrectResult.data!.name).toBe("Kenenisa Bekele");
      expect(resurrectResult.data!.isDeleted).toBe(false);
      expect(resurrectResult.data!.status).toBe("active");
    }
  });

  test("creating member should fail with 403 FORBIDDEN if the soft-deleted user was banned", async () => {
    await connection
      .insert(members)
      .values({
        gymId: primaryGymId,
        name: "Banned Archived Member",
        phoneNumber: "+251911999999",
        isDeleted: true,
        status: "banned",
      })
      .returning();

    const result = await userService.createMember(primaryGymId, {
      name: "Attempted Reactivation",
      phoneNumber: "+251911999999",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(403);
      expect(result.error.code).toBe("FORBIDDEN");
    }
  });

  test("cross-tenant access guard: Gym B cannot view, update, or toggle members belonging to Gym A", async () => {
    const [unauthorizedGym] = await connection
      .insert(gyms)
      .values({
        name: "Unauthorized Gym Branch",
        slug: "unauthorized_gym_branch",
      })
      .returning();

    const [authorizedMember] = await connection
      .insert(members)
      .values({
        gymId: primaryGymId,
        name: "Derartu Tulu",
        phoneNumber: "+251911776655",
      })
      .returning();

    // 1. Get member from Gym A using Gym B ID -> 404 NOT_FOUND
    const crossTenantGetResult = await userService.getMemberById(
      unauthorizedGym.id,
      authorizedMember.id,
    );
    expect(crossTenantGetResult.ok).toBe(false);
    expect(crossTenantGetResult.status).toBe(404);

    // 2. Update member from Gym A using Gym B ID -> 404 NOT_FOUND
    const crossTenantUpdateResult = await userService.updateMember(
      unauthorizedGym.id,
      authorizedMember.id,
      { name: "Hacked Name" },
    );
    expect(crossTenantUpdateResult.ok).toBe(false);
    expect(crossTenantUpdateResult.status).toBe(404);

    // 3. Archive or restore member from Gym A using Gym B ID -> 404 NOT_FOUND
    const crossTenantArchiveResult = await userService.archiveMember(
      unauthorizedGym.id,
      authorizedMember.id,
    );
    expect(crossTenantArchiveResult.ok).toBe(false);
    expect(crossTenantArchiveResult.status).toBe(404);

    const crossTenantRestoreResult = await userService.restoreMember(
      unauthorizedGym.id,
      authorizedMember.id,
    );
    expect(crossTenantRestoreResult.ok).toBe(false);
    expect(crossTenantRestoreResult.status).toBe(404);

    // 4. List members in Gym B -> Must NOT contain member from Gym A
    const crossTenantListResult = await userService.getAllMembers(
      unauthorizedGym.id,
      1,
      20,
    );
    expect(crossTenantListResult.ok).toBe(true);
    if (crossTenantListResult.ok) {
      const foundMember = crossTenantListResult.data.find(
        (m) => m.id === authorizedMember.id,
      );
      expect(foundMember).toBeUndefined();
    }
  });

  test("getting all members should pass with 200 and pagination metadata", async () => {
    const listResult = await userService.getAllMembers(primaryGymId, 1, 20);
    expect(listResult.ok).toBe(true);
    expect(listResult.status).toBe(200);
    expect(listResult.pagination).toBeDefined();
    expect(listResult.pagination.totalMembers).toBeGreaterThanOrEqual(1);
    expect(listResult.pagination.limit).toBe(20);
  });

  test("getting a member with a valid id should pass with 200", async () => {
    const [activeMember] = await connection
      .insert(members)
      .values({
        name: "Tirunesh Dibaba",
        gymId: primaryGymId,
        phoneNumber: "+251911334444",
        email: "tirunesh@gym.et",
      })
      .returning();

    const fetchResult = await userService.getMemberById(
      primaryGymId,
      activeMember.id,
    );

    expect(fetchResult.ok).toBe(true);
    expect(fetchResult.data!.name).toBe("Tirunesh Dibaba");
    expect(fetchResult.status).toBe(200);
  });

  test("getting a user by id should fail if provided a non-existent UUID with 404", async () => {
    const nonExistentResult = await userService.getMemberById(
      primaryGymId,
      "00000000-0000-0000-0000-000000000000",
    );

    expect(nonExistentResult.ok).toBe(false);
    expect(nonExistentResult.error!.code).toBe("NOT_FOUND");
    expect(nonExistentResult.status).toBe(404);
  });

  test("getting all members filtered by valid phone number should pass with 200", async () => {
    const searchResult = await userService.getAllMembers(
      primaryGymId,
      1,
      10,
      "0911334444",
    );

    expect(searchResult.ok).toBe(true);
    expect(searchResult.status).toBe(200);
    expect(searchResult.data.length).toBeGreaterThanOrEqual(1);
  });

  test("getting all members with non-matching filter should return empty array and 0 total", async () => {
    const emptySearchResult = await userService.getAllMembers(
      primaryGymId,
      1,
      10,
      "non-matching-phone-or-name-query",
    );

    expect(emptySearchResult.ok).toBe(true);
    expect(emptySearchResult.status).toBe(200);
    expect(emptySearchResult.data).toEqual([]);
    expect(emptySearchResult.pagination.totalMembers).toBe(0);
  });

  test("updating member should pass with 200 when provided with valid phone and email", async () => {
    const [memberToUpdate] = await connection
      .insert(members)
      .values({
        name: "Haile Gebrselassie",
        gymId: primaryGymId,
        phoneNumber: "+251922334455",
        email: "haile.original@gym.et",
      })
      .returning();

    const updateResult = await userService.updateMember(
      primaryGymId,
      memberToUpdate.id,
      {
        name: "Haile Gebrselassie Updated",
        phoneNumber: "+251933224455",
        email: "haile.updated@gym.et",
      },
    );

    expect(updateResult.ok).toBe(true);
    if (updateResult.ok) {
      expect(updateResult.data.name).toBe("Haile Gebrselassie Updated");
      expect(updateResult.data.phoneNumber).toBe("+251933224455");
      expect(updateResult.data.email).toBe("haile.updated@gym.et");
      expect(updateResult.status).toBe(200);
    }
  });

  test("updating member should fail with 404 if provided with non-existent UUID", async () => {
    const nonExistentUpdateResult = await userService.updateMember(
      primaryGymId,
      "00000000-0000-0000-0000-000000000000",
      {
        name: "Ghost Member",
        phoneNumber: "+251988224455",
        email: "ghost@gym.et",
      },
    );

    expect(nonExistentUpdateResult.ok).toBe(false);
    if (!nonExistentUpdateResult.ok) {
      expect(nonExistentUpdateResult.status).toBe(404);
      expect(nonExistentUpdateResult.error.code).toBe("NOT_FOUND");
    }
  });

  describe("archiving and restoring", () => {
    const isDeleted = async (id: string) => {
      const [row] = await connection
        .select({ isDeleted: members.isDeleted })
        .from(members)
        .where(eq(members.id, id));
      return row.isDeleted;
    };

    test("archiving a member marks them archived", async () => {
      const [member] = await connection
        .insert(members)
        .values({ name: "Mulugeta Member", gymId: primaryGymId, phoneNumber: "+251988998877" })
        .returning();

      const result = await userService.archiveMember(primaryGymId, member.id);

      expect(result).toEqual({ ok: true, data: { message: "member archived successfully" }, status: 200 });
      expect(await isDeleted(member.id)).toBe(true);
    });

    test("archiving the same member twice leaves them archived, so a retried request is safe", async () => {
      const [member] = await connection
        .insert(members)
        .values({ name: "Retry Member", gymId: primaryGymId, phoneNumber: "+251988998878" })
        .returning();

      const first = await userService.archiveMember(primaryGymId, member.id);
      const retry = await userService.archiveMember(primaryGymId, member.id);

      expect(first.ok).toBe(true);
      expect(retry.ok).toBe(true);
      expect(await isDeleted(member.id)).toBe(true);
    });

    test("restoring an archived member brings them back", async () => {
      const [member] = await connection
        .insert(members)
        .values({ name: "Restored Member", gymId: primaryGymId, phoneNumber: "+251988998879", isDeleted: true })
        .returning();

      const result = await userService.restoreMember(primaryGymId, member.id);

      expect(result).toEqual({ ok: true, data: { message: "member restored successfully" }, status: 200 });
      expect(await isDeleted(member.id)).toBe(false);
    });

    test("restoring the same member twice leaves them active", async () => {
      const [member] = await connection
        .insert(members)
        .values({ name: "Restore Retry", gymId: primaryGymId, phoneNumber: "+251988998880", isDeleted: true })
        .returning();

      await userService.restoreMember(primaryGymId, member.id);
      const retry = await userService.restoreMember(primaryGymId, member.id);

      expect(retry.ok).toBe(true);
      expect(await isDeleted(member.id)).toBe(false);
    });

    test("archiving or restoring an unknown member fails with 404", async () => {
      const unknownId = "00000000-0000-0000-0000-000000000000";

      const archive = await userService.archiveMember(primaryGymId, unknownId);
      const restore = await userService.restoreMember(primaryGymId, unknownId);

      expect(archive).toMatchObject({ ok: false, status: 404, error: { code: "NOT_FOUND" } });
      expect(restore).toMatchObject({ ok: false, status: 404, error: { code: "NOT_FOUND" } });
    });
  });

  test("creating member should fail with 409 CONFLICT if email already exists in the gym", async () => {
    // 1. Seed existing member with an email
    await connection.insert(members).values({
      gymId: primaryGymId,
      name: "Existing Email User",
      phoneNumber: "+251977770001",
      email: "duplicate@gym.et",
    });

    // 2. Attempt to create another member with different phone but identical email
    const result = await userService.createMember(primaryGymId, {
      name: "New Member Same Email",
      phoneNumber: "+251977770002",
      email: "duplicate@gym.et",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.status).toBe(409);
      expect(result.error.code).toBe("CONFLICT");
      expect(result.error.message).toContain("email");
    }
  });

  test("updating member should fail with 409 CONFLICT if updated email belongs to another user", async () => {
    // 1. Seed two distinct members
    await connection
      .insert(members)
      .values({
        gymId: primaryGymId,
        name: "Member A",
        phoneNumber: "+251977770003",
        email: "member.a@gym.et",
      })
      .returning();

    const [memberB] = await connection
      .insert(members)
      .values({
        gymId: primaryGymId,
        name: "Member B",
        phoneNumber: "+251977770004",
        email: "member.b@gym.et",
      })
      .returning();

    // 2. Attempt to update Member B's email to Member A's email
    const updateResult = await userService.updateMember(
      primaryGymId,
      memberB.id,
      {
        email: "member.a@gym.et",
      },
    );

    expect(updateResult.ok).toBe(false);
    if (!updateResult.ok) {
      expect(updateResult.status).toBe(409);
      expect(updateResult.error.code).toBe("CONFLICT");
    }
  });

  test("paging through members returns every member exactly once, even if one is edited mid-way", async () => {
    const [pagingGym] = await connection
      .insert(gyms)
      .values({ name: "Paging Gym", slug: "paging_gym" })
      .returning();

    // One insert = one transaction, so all six get the SAME createdAt:
    // only the id tiebreaker decides their order.
    const inserted = await connection
      .insert(members)
      .values(
        [1, 2, 3, 4, 5, 6].map((n) => ({
          gymId: pagingGym.id,
          name: `Paging Member ${n}`,
          phoneNumber: `+25191100000${n}`,
        })),
      )
      .returning({ id: members.id });

    const page1 = await userService.getAllMembers(pagingGym.id, 1, 2);

    // Edit a member already shown: Postgres writes a new row version,
    // which changes the physical row order on disk.
    await connection
      .update(members)
      .set({ name: "Edited Between Pages" })
      .where(eq(members.id, page1.data[0].id));

    const page2 = await userService.getAllMembers(pagingGym.id, 2, 2);
    const page3 = await userService.getAllMembers(pagingGym.id, 3, 2);

    const seenIds = [...page1.data, ...page2.data, ...page3.data].map((m) => m.id);
    expect(seenIds.sort()).toEqual(inserted.map((m) => m.id).sort());
  });
});
