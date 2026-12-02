import { connection, type Transaction } from "../config/connection.ts";
import { eq, and, ne } from "drizzle-orm";
import { members } from "../db/schema.ts";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  findActivePlan,
  findSaleByIdempotencyKey,
  replaySale,
  sellMembership,
  type SaleResult,
} from "./membership.service.ts";
import type { SalePayment } from "../schema/payment.schema.ts";
import type { EnrollmentInput } from "../schema/enrollment.schema.ts";

type Member = typeof members.$inferSelect;
type Enrollee =
  | { ok: true; member: Member; outcome: "new" | "returned" }
  | {
      ok: false;
      error: {
        code: string;
        message: string;
        details?: { memberId: string; name: string };
      };
      status: ContentfulStatusCode;
    };

/** Finds who the sale is for: a new member, or a restored archived one. Every error returns before any write. */
const resolveEnrollee = async (
  tx: Transaction,
  gymId: string,
  userData: EnrollmentInput["userData"],
): Promise<Enrollee> => {
  // phoneNumber is already normalized by phoneSchema at the request border.
  const { name, phoneNumber, email } = userData;

  const [existing] = await tx
    .select()
    .from(members)
    .where(and(eq(members.gymId, gymId), eq(members.phoneNumber, phoneNumber)))
    .for("update");
  if (!existing) {
    if (email) {
      const [emailOwner] = await tx
        .select()
        .from(members)
        .where(and(eq(members.gymId, gymId), eq(members.email, email)));

      if (emailOwner) {
        return {
          ok: false as const,
          error: {
            code: "CONFLICT",
            message: "email is already in use by another person",
          },
          status: 409 as ContentfulStatusCode,
        };
      }
    }
    const [created] = await tx
      .insert(members)
      .values({ gymId, name, phoneNumber, email })
      .returning();
    return {
      ok: true as const,
      member: created,
      outcome: "new",
    };
  }

  if (existing.status === "banned") {
    return {
      ok: false as const,
      error: {
        code: "MEMBER_BANNED",
        message: "member is banned contact owner or admin to unban",
      },
      status: 403 as ContentfulStatusCode,
    };
  }

  if (existing.isDeleted) {
    if (email) {
      const [emailOwner] = await tx
        .select()
        .from(members)
        .where(
          and(
            eq(members.gymId, gymId),
            eq(members.email, email),
            ne(members.id, existing.id),
          ),
        );
      if (emailOwner) {
        return {
          ok: false as const,
          error: {
            code: "CONFLICT",
            message: "email is already in use by another person",
          },
          status: 409 as ContentfulStatusCode,
        };
      }
    }
    const [restored] = await tx
      .update(members)
      .set({ name, isDeleted: false, email, status: "active" })
      .where(and(eq(members.gymId, gymId), eq(members.id, existing.id)))
      .returning();
    return {
      ok: true as const,
      member: restored,
      outcome: "returned",
    };
  }
  return {
    ok: false as const,
    error: {
      code: "ALREADY_A_MEMBER",
      message: "user is already a member",
      details: {
        memberId: existing.id,
        name: existing.name,
      },
    },
    status: 409 as ContentfulStatusCode,
  };
};

/**
 * The front desk enrolls a person by phone: a new person is created, an
 * archived member is restored, then the plan is sold with its payment, all in
 * one transaction. A current member gets 409 ALREADY_A_MEMBER (they renew
 * through purchaseMembership); a banned one gets 403 MEMBER_BANNED.
 */
export const enrollment = async (
  gymId: string,
  staffId: string,
  planId: string,
  userData: EnrollmentInput["userData"],
  paymentData: SalePayment,
  idempotencyKey: string,
) => {
  return await connection.transaction(async (tx) => {
    // A retry finds the sale its lost first attempt made. Two attempts at the
    // same moment are stopped by the unique index on (gym_id, idempotency_key).
    const previous = await findSaleByIdempotencyKey(tx, gymId, idempotencyKey);
    if (previous) {
      return replaySale(
        previous,
        previous.member.phoneNumber === userData.phoneNumber,
      );
    }

    const plan = await findActivePlan(tx, gymId, planId);
    if (!plan) {
      return {
        ok: false as const,
        error: {
          code: "NOT_FOUND",
          message: "no membership plan found with the provided Id",
        },
        status: 404 as ContentfulStatusCode,
      };
    }

    const enrollee = await resolveEnrollee(tx, gymId, userData);
    if (!enrollee.ok) return enrollee;

    // A returning (archived) member may still have paid days left: stack on them.
    const { membership, paymentRecord } = await sellMembership(
      tx,
      gymId,
      staffId,
      enrollee.member.id,
      plan,
      paymentData,
      idempotencyKey,
    );

    const data: SaleResult = {
      outcome: enrollee.outcome,
      member: enrollee.member,
      membership,
      payment: paymentRecord,
    };
    return { ok: true as const, data, status: 201 as ContentfulStatusCode };
  });
};
