import { and, asc, count, desc, eq, gt, gte, lt, ne, or } from "drizzle-orm";
import {
  connection,
  type DbOrTx,
  type Transaction,
} from "../config/connection.ts";
import {
  membershipPlans,
  memberships,
  members,
  payments,
} from "../db/schema.ts";
import { recordPayment } from "./payment.service.ts";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { type SalePayment } from "../schema/payment.schema.ts";

type MembershipPlan = typeof membershipPlans.$inferSelect;
type Membership = typeof memberships.$inferSelect;
type PaymentRecord = typeof payments.$inferSelect;
type Member = typeof members.$inferSelect;

/** One sale: who bought, what they got, and what they paid. */
export type Sale = {
  member: Member;
  membership: Membership;
  payment: PaymentRecord;
};

/** What every sale endpoint answers. `already_recorded` means a retry: nothing new was written. */
export type SaleResult = Sale & {
  outcome: "new" | "returned" | "renewed" | "already_recorded";
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * When a new membership starts. If the member still has an active membership,
 * the new one starts when it ends (renewal stacking), so paid days are never
 * lost. Otherwise it starts at `requestedStart`.
 * Used by every path that creates a membership (renewal and enrollment).
 */
export const resolveMembershipStartDate = async (
  db: DbOrTx,
  gymId: string,
  memberId: string,
  requestedStart: Date,
): Promise<Date> => {
  const [currentMembership] = await db
    .select({ endDate: memberships.endDate })
    .from(memberships)
    .where(
      and(
        eq(memberships.memberId, memberId),
        eq(memberships.gymId, gymId),
        eq(memberships.status, "active"),
        gte(memberships.endDate, new Date()),
      ),
    )
    .orderBy(desc(memberships.endDate))
    .limit(1);

  if (currentMembership) {
    return currentMembership.endDate;
  }
  return requestedStart;
};

/**
 * A membership ends at the last millisecond of its final day, so the member
 * keeps access all of that day. "End of day" uses the server's timezone.
 */

export const calculateMembershipEndDate = (
  startDate: Date,
  durationDays: number,
): Date => {
  const endDate = new Date(startDate.getTime() + durationDays * DAY_MS);
  endDate.setHours(23, 59, 59, 999);
  return endDate;
};
export const findActivePlan = async (
  db: DbOrTx,
  gymId: string,
  planId: string,
): Promise<MembershipPlan | undefined> => {
  const [activePlan] = await db
    .select()
    .from(membershipPlans)
    .where(
      and(
        eq(membershipPlans.gymId, gymId),
        eq(membershipPlans.id, planId),
        eq(membershipPlans.isDeleted, false),
      ),
    );
  if (!activePlan) {
    return undefined;
  }

  return activePlan;
};

export const sellMembership = async (
  tx: Transaction,
  gymId: string,
  staffId: string,
  memberId: string,
  plan: MembershipPlan,
  payment: SalePayment,
  idempotencyKey: string,
): Promise<{ membership: Membership; paymentRecord: PaymentRecord }> => {
  //what does sell membership needs to do
  // it needs to create a memebrship with recordPayments, if one fail teh other should fail this is the only purpose of this \
  // it shouldn't validate since it will be passed to it after validating there is an existing plan , staff, and memebr so not fialure point i guess

  await tx
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.id, memberId), eq(members.gymId, gymId)))
    .for("update"); // locking the member so there is no tow reads happening at the smae time

  const startDate = await resolveMembershipStartDate(
    tx,
    gymId,
    memberId,
    new Date(),
  );
  const endDate = calculateMembershipEndDate(startDate, plan.duration);
  const [membership] = await tx
    .insert(memberships)
    .values({
      memberId: memberId,
      gymId: gymId,
      planId: plan.id,
      startDate: startDate,
      endDate: endDate,
    })
    .returning();

  const result = await recordPayment(
    gymId,
    membership.id,
    staffId,
    {
      amount: plan.price,
      paymentMethod: payment.paymentMethod,
      referenceCode: payment.referenceCode,
      idempotencyKey,
    },
    tx,
  );
  if (!result.ok) {
    throw new Error(
      `Recording the sale payment failed: ${result.error.code}, message: (${result.error.message})`,
    );
  }
  return { membership: membership, paymentRecord: result.data };
};

/** The sale an earlier request made with this Idempotency-Key, if any. */
export const findSaleByIdempotencyKey = async (
  db: DbOrTx,
  gymId: string,
  idempotencyKey: string,
): Promise<Sale | undefined> => {
  const [sale] = await db
    .select({ member: members, membership: memberships, payment: payments })
    .from(payments)
    .innerJoin(memberships, eq(memberships.id, payments.membershipId))
    .innerJoin(members, eq(members.id, memberships.memberId))
    .where(
      and(
        eq(payments.gymId, gymId),
        eq(payments.idempotencyKey, idempotencyKey),
      ),
    );
  return sale;
};

/**
 * The answer to a retried sale. For the same member it is the original sale,
 * so the client gets the answer the lost response would have given. For
 * another member the key was reused by mistake: never hand back their sale.
 */
export const replaySale = (sale: Sale, sameMember: boolean) => {
  if (!sameMember) {
    return {
      ok: false as const,
      error: {
        code: "IDEMPOTENCY_KEY_REUSED",
        message: "This Idempotency-Key was already used for another sale",
      },
      status: 409 as ContentfulStatusCode,
    };
  }
  const data: SaleResult = { outcome: "already_recorded", ...sale };
  return { ok: true as const, data, status: 200 as ContentfulStatusCode };
};

export const purchaseMembership = async (
  gymId: string,
  staffId: string,
  memberId: string,
  planId: string,
  paymentData: SalePayment,
  idempotencyKey: string,
) => {
  return await connection.transaction(async (tx) => {
    // 1. Validate target member exists in this gym
    const [targetUser] = await tx
      .select()
      .from(members)
      .where(
        and(
          eq(members.id, memberId),
          eq(members.gymId, gymId),
          eq(members.isDeleted, false),
        ),
      )
      .for("update");

    if (!targetUser) {
      return {
        ok: false as const,
        error: {
          code: "NOT_FOUND",
          message: "Active member not found with the provided userId",
        },
        status: 404 as ContentfulStatusCode,
      };
    }

    // After the member lock, so a retry racing its original waits and then finds it.
    const previous = await findSaleByIdempotencyKey(tx, gymId, idempotencyKey);
    if (previous) return replaySale(previous, previous.member.id === memberId);

    if (targetUser.status === "banned") {
      return {
        ok: false as const,
        error: {
          code: "MEMBER_BANNED",
          message:
            "User is banned. Contact the owner to resolve the issue before issuing a membership.",
        },
        status: 403 as ContentfulStatusCode,
      };
    }
    // 2. Validate target plan exists in this gym
    const targetPlan = await findActivePlan(tx, gymId, planId);

    if (!targetPlan) {
      return {
        ok: false as const,
        error: {
          code: "NOT_FOUND",
          message: "Active membership plan not found with the provided planId",
        },
        status: 404 as ContentfulStatusCode,
      };
    }

    const { membership, paymentRecord } = await sellMembership(
      tx,
      gymId,
      staffId,
      memberId,
      targetPlan,
      paymentData,
      idempotencyKey,
    );
    const [member] =
      targetUser.status === "inactive"
        ? await tx
            .update(members)
            .set({ status: "active" })
            .where(and(eq(members.id, memberId), eq(members.gymId, gymId)))
            .returning()
        : [targetUser];

    const data: SaleResult = {
      outcome: "renewed",
      member,
      membership,
      payment: paymentRecord,
    };
    return { ok: true as const, data, status: 201 as ContentfulStatusCode };
  });
};

export const getAllMemberships = async (
  gymId: string,
  page: number = 1,
  limit: number = 10,
  statusFilter?: "active" | "expired" | "voided",
  userIdFilter?: string,
) => {
  const offset = (page - 1) * limit;
  const now = new Date();

  const conditions = [eq(memberships.gymId, gymId)];

  if (statusFilter) {
    if (statusFilter === "active") {
      conditions.push(
        eq(memberships.status, "active"),
        gte(memberships.endDate, now),
      );
    } else if (statusFilter === "expired") {
      const expiredCondition = or(
        eq(memberships.status, "expired"),
        and(eq(memberships.status, "active"), lt(memberships.endDate, now)),
      );
      if (expiredCondition) {
        conditions.push(expiredCondition);
      }
    } else {
      conditions.push(eq(memberships.status, statusFilter));
    }
  }

  if (userIdFilter) {
    conditions.push(eq(memberships.memberId, userIdFilter));
  }

  const filterCondition = and(...conditions);

  const [{ total }] = await connection
    .select({ total: count() })
    .from(memberships)
    .innerJoin(
      members,
      and(
        eq(memberships.memberId, members.id),
        eq(members.gymId, gymId),
        eq(members.isDeleted, false),
      ),
    )
    .leftJoin(
      membershipPlans,
      and(
        eq(memberships.planId, membershipPlans.id),
        eq(membershipPlans.gymId, gymId),
      ),
    )
    .where(filterCondition);

  const rawRecords = await connection
    .select({
      id: memberships.id,
      gymId: memberships.gymId,
      userId: memberships.memberId,
      memberName: members.name,
      memberPhone: members.phoneNumber,
      planId: memberships.planId,
      planName: membershipPlans.name,
      planPrice: membershipPlans.price,
      planDuration: membershipPlans.duration,
      startDate: memberships.startDate,
      endDate: memberships.endDate,
      status: memberships.status,
      createdAt: memberships.createdAt,
    })
    .from(memberships)
    .innerJoin(
      members,
      and(
        eq(memberships.memberId, members.id),
        eq(members.gymId, gymId),
        eq(members.isDeleted, false),
      ),
    )
    .leftJoin(
      membershipPlans,
      and(
        eq(memberships.planId, membershipPlans.id),
        eq(membershipPlans.gymId, gymId),
      ),
    )
    .where(filterCondition)
    // Newest first; id breaks ties so pages never repeat or skip rows.
    .orderBy(desc(memberships.createdAt), asc(memberships.id))
    .limit(limit)
    .offset(offset);

  const records = rawRecords.map((membershipRecord) => {
    let computedStatus = membershipRecord.status;
    if (
      membershipRecord.status === "active" &&
      membershipRecord.endDate < now
    ) {
      computedStatus = "expired";
    }

    return {
      ...membershipRecord,
      status: computedStatus,
    };
  });

  const totalCount = Number(total);

  return {
    ok: true as const,
    data: records,
    pagination: {
      total: totalCount,
      totalMemberships: totalCount,
      page,
      limit,
      totalPages: Math.ceil(totalCount / limit),
    },
    status: 200 as ContentfulStatusCode,
  };
};

export const getMembershipById = async (gymId: string, id: string) => {
  const now = new Date();

  const [rawRecord] = await connection
    .select({
      id: memberships.id,
      gymId: memberships.gymId,
      userId: memberships.memberId,
      memberName: members.name,
      memberPhone: members.phoneNumber,
      planId: memberships.planId,
      planName: membershipPlans.name,
      planPrice: membershipPlans.price,
      planDuration: membershipPlans.duration,
      startDate: memberships.startDate,
      endDate: memberships.endDate,
      status: memberships.status,
      voidedAt: memberships.voidedAt,
      voidedBy: memberships.voidedBy,
      voidReason: memberships.voidReason,
      createdAt: memberships.createdAt,
    })
    .from(memberships)
    .innerJoin(
      members,
      and(
        eq(memberships.memberId, members.id),
        eq(members.gymId, gymId),
        eq(members.isDeleted, false),
      ),
    )
    .leftJoin(
      membershipPlans,
      and(
        eq(memberships.planId, membershipPlans.id),
        eq(membershipPlans.gymId, gymId),
      ),
    )
    .where(and(eq(memberships.id, id), eq(memberships.gymId, gymId)));

  if (!rawRecord) {
    return {
      ok: false as const,
      error: {
        code: "NOT_FOUND",
        message: "Membership not found with the provided ID",
      },
      status: 404 as ContentfulStatusCode,
    };
  }

  let computedStatus = rawRecord.status;
  if (rawRecord.status === "active" && rawRecord.endDate < now) {
    computedStatus = "expired";
  }

  const record = {
    ...rawRecord,
    status: computedStatus,
  };

  return {
    ok: true as const,
    data: record,
    status: 200 as ContentfulStatusCode,
  };
};
/**
 * Marks a sale as a staff mistake. A void is final: the sale stays on record
 * with who voided it, when and why, and it no longer counts as paid time.
 * Plans stacked behind it move up to close the gap, each keeping its length.
 */
export const voidMembership = async (
  gymId: string,
  id: string,
  voidedBy: string,
  voidReason: string,
  now: Date = new Date(),
) => {
  return await connection.transaction(async (tx) => {
    const [target] = await tx
      .select({ memberId: memberships.memberId })
      .from(memberships)
      .where(and(eq(memberships.gymId, gymId), eq(memberships.id, id)));
    if (!target) {
      return {
        ok: false as const,
        error: {
          code: "NOT_FOUND",
          message: "Membership not found with the provided ID",
        },
        status: 404 as ContentfulStatusCode,
      };
    }

    // The same lock a sale takes, so a void and a sale for this member run one after the other.
    await tx
      .select({ id: members.id })
      .from(members)
      .where(and(eq(members.gymId, gymId), eq(members.id, target.memberId)))
      .for("update");

    // Checking the status inside the update means two voids at once cannot both win.
    const [voided] = await tx
      .update(memberships)
      .set({ status: "voided", voidedAt: now, voidedBy, voidReason })
      .where(
        and(
          eq(memberships.id, id),
          eq(memberships.gymId, gymId),
          ne(memberships.status, "voided"),
        ),
      )
      .returning();
    if (!voided) {
      return {
        ok: false as const,
        error: {
          code: "ALREADY_VOIDED",
          message: "This membership is already voided",
        },
        status: 409 as ContentfulStatusCode,
      };
    }

    // A plan that had already ended leaves no gap, so nothing needs to move.
    if (voided.endDate >= now) {
      // Only plans queued behind the voided one move; plans in front keep their dates.
      const stackedMemberships = await tx
        .select()
        .from(memberships)
        .where(
          and(
            eq(memberships.gymId, gymId),
            eq(memberships.memberId, target.memberId),
            eq(memberships.status, "active"),
            gt(memberships.startDate, now),
            gt(memberships.startDate, voided.startDate),
          ),
        )
        .orderBy(asc(memberships.startDate));

      // The first takes the voided plan's slot, or starts now if that slot had already begun.
      let nextStart = voided.startDate > now ? voided.startDate : now;
      for (const stacked of stackedMemberships) {
        const days = Math.round(
          (stacked.endDate.getTime() - stacked.startDate.getTime()) / DAY_MS,
        );
        const endDate = calculateMembershipEndDate(nextStart, days);
        await tx
          .update(memberships)
          .set({ startDate: nextStart, endDate })
          .where(
            and(eq(memberships.gymId, gymId), eq(memberships.id, stacked.id)),
          );
        nextStart = endDate;
      }
    }

    return {
      ok: true as const,
      data: voided,
      status: 200 as ContentfulStatusCode,
    };
  });
};
