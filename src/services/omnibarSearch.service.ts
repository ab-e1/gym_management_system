import { and, asc, desc, eq, inArray, like, ilike, or } from "drizzle-orm";
import { connection } from "../config/connection.ts";
import { membershipPlans, memberships, members } from "../db/schema.ts";
import {
  escapeSqlLikePattern,
  normalizePhoneNumber,
} from "../utils/helpers.ts";
import type { ContentfulStatusCode } from "hono/utils/http-status";

export type OmnibarMemberSummary = {
  id: string;
  name: string;
  phoneNumber: string;
  email: string | null;
  photoUrl: string | null;
  status: "active" | "inactive" | "banned";
  isDeleted: boolean;
};

export type OmnibarActiveMembership = {
  id: string;
  planId: string;
  planName: string;
  startDate: string;
  endDate: string;
  daysRemaining: number;
  /** The end of all paid time, including renewals stacked after this one. */
  paidUntil: string;
};

export type OmnibarExpiredMembership = {
  id: string;
  planId: string;
  planName: string;
  startDate: string;
  endDate: string;
  daysExpired: number;
};

export type OmnibarAction =
  | "ENROLL"
  | "CHECK_IN"
  | "RENEW"
  | "RENEW_EARLY"
  | "ASSIGN_MEMBERSHIP"
  | "NO_ENTRY"
  | "CONTACT_OWNER";

export type PhoneSearchResult =
  | {
      type: "PHONE_MATCH";
      state: "NOT_FOUND";
      searchedPhone: string;
      availableActions: OmnibarAction[];
    }
  | {
      type: "PHONE_MATCH";
      state: "BANNED_OR_SUSPENDED";
      member: OmnibarMemberSummary;
      availableActions: OmnibarAction[];
    }
  | {
      type: "PHONE_MATCH";
      state: "ARCHIVED";
      member: OmnibarMemberSummary;
      availableActions: OmnibarAction[];
    }
  | {
      type: "PHONE_MATCH";
      state: "NO_MEMBERSHIP";
      member: OmnibarMemberSummary;
      availableActions: OmnibarAction[];
    }
  | {
      type: "PHONE_MATCH";
      state: "EXPIRED";
      member: OmnibarMemberSummary;
      latestMembership: OmnibarExpiredMembership;
      availableActions: OmnibarAction[];
    }
  | {
      type: "PHONE_MATCH";
      state: "ACTIVE";
      member: OmnibarMemberSummary;
      activeMembership: OmnibarActiveMembership;
      availableActions: OmnibarAction[];
    };

export type CandidateMemberCard = {
  id: string;
  name: string;
  phoneNumber: string;
  photoUrl: string | null;
  state: OmnibarState["state"];
  planName: string | null;
  daysRemaining?: number;
  paidUntil?: string;
  daysExpired?: number;
};

export type NameSearchResult = {
  type: "NAME_MATCH";
  query: string;
  totalFound: number;
  candidates: CandidateMemberCard[];
};

export type OmnibarSearchResult = PhoneSearchResult | NameSearchResult;

export type OmnibarSearchServiceResult =
  | {
      ok: true;
      data: OmnibarSearchResult;
      status: ContentfulStatusCode;
    }
  | {
      ok: false;
      error: {
        code: string;
        message: string;
      };
      status: ContentfulStatusCode;
    };

export type OmnibarMembershipRow = {
  id: string;
  planId: string;
  planName: string | null;
  startDate: Date;
  endDate: Date;
  status: "active" | "expired" | "cancelled";
};

export type OmnibarState =
  | { state: "BANNED_OR_SUSPENDED" }
  | { state: "ARCHIVED" }
  | { state: "NO_MEMBERSHIP" }
  | { state: "EXPIRED"; membership: OmnibarMembershipRow; daysExpired: number }
  | {
      state: "ACTIVE";
      membership: OmnibarMembershipRow;
      daysRemaining: number;
      paidUntil: Date;
    };

/**
 * What the front desk sees for a member right now, used by both searches.
 * ACTIVE needs a paid membership running now; a renewal stacked after it only
 * extends paidUntil. Cancelled memberships never count.
 */
export const omnibarState = (
  member: { status: "active" | "inactive" | "banned"; isDeleted: boolean },
  memberships: OmnibarMembershipRow[],
  now: Date,
): OmnibarState => {
  if (member.status === "banned") return { state: "BANNED_OR_SUSPENDED" };
  if (member.isDeleted) return { state: "ARCHIVED" };

  // Earliest end first: the first running plan is the one in use now,
  // and the last one in a list is the latest to end.
  const byEndDate = memberships.toSorted(
    (a, b) => a.endDate.getTime() - b.endDate.getTime(),
  );

  const paid = byEndDate.filter((m) => m.status === "active");
  const running = paid.find((m) => m.startDate <= now && now <= m.endDate);
  if (running) {
    return {
      state: "ACTIVE",
      membership: running,
      daysRemaining: daysBetween(now, running.endDate),
      paidUntil: (paid.at(-1) ?? running).endDate,
    };
  }

  const ended = byEndDate.filter(
    (m) => m.status === "expired" || (m.status === "active" && m.endDate < now),
  );
  const lastEnded = ended.at(-1);
  if (lastEnded) {
    return {
      state: "EXPIRED",
      membership: lastEnded,
      daysExpired: daysBetween(lastEnded.endDate, now),
    };
  }

  return { state: "NO_MEMBERSHIP" };
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** Whole days from `from` to `to`, rounded up, never below 0. */
const daysBetween = (from: Date, to: Date) =>
  Math.max(0, Math.ceil((to.getTime() - from.getTime()) / DAY_MS));

const planNameOf = (m: OmnibarMembershipRow) => m.planName ?? "Standard Plan";

const toMembershipCard = (m: OmnibarMembershipRow) => ({
  id: m.id,
  planId: m.planId,
  planName: planNameOf(m),
  startDate: m.startDate.toISOString(),
  endDate: m.endDate.toISOString(),
});

const toPhoneCard = (
  member: OmnibarMemberSummary,
  desk: OmnibarState,
): PhoneSearchResult => {
  const type = "PHONE_MATCH";
  switch (desk.state) {
    case "BANNED_OR_SUSPENDED":
      return {
        type,
        state: desk.state,
        member,
        availableActions: ["NO_ENTRY", "CONTACT_OWNER"],
      };
    case "ARCHIVED":
      return { type, state: desk.state, member, availableActions: ["ENROLL"] };
    case "NO_MEMBERSHIP":
      return {
        type,
        state: desk.state,
        member,
        availableActions: ["ASSIGN_MEMBERSHIP"],
      };
    case "EXPIRED":
      return {
        type,
        state: desk.state,
        member,
        latestMembership: {
          ...toMembershipCard(desk.membership),
          daysExpired: desk.daysExpired,
        },
        availableActions: ["RENEW"],
      };
    case "ACTIVE":
      return {
        type,
        state: desk.state,
        member,
        activeMembership: {
          ...toMembershipCard(desk.membership),
          daysRemaining: desk.daysRemaining,
          paidUntil: desk.paidUntil.toISOString(),
        },
        availableActions: ["CHECK_IN", "RENEW_EARLY"],
      };
  }
};

const toCandidateCard = (
  candidate: Pick<CandidateMemberCard, "id" | "name" | "phoneNumber" | "photoUrl">,
  desk: OmnibarState,
): CandidateMemberCard => {
  const { id, name, phoneNumber, photoUrl } = candidate;
  const card = { id, name, phoneNumber, photoUrl, state: desk.state };
  switch (desk.state) {
    case "ACTIVE":
      return {
        ...card,
        planName: planNameOf(desk.membership),
        daysRemaining: desk.daysRemaining,
        paidUntil: desk.paidUntil.toISOString(),
      };
    case "EXPIRED":
      return {
        ...card,
        planName: planNameOf(desk.membership),
        daysExpired: desk.daysExpired,
      };
    default:
      return { ...card, planName: null };
  }
};

export const omnibarSearch = async (
  gymId: string,
  query: string,
  limit: number = 5,
): Promise<OmnibarSearchServiceResult> => {
  const trimmed = query.trim();
  const cleanedDigits = trimmed.replace(/[\s-]/g, "");

  // A valid Ethiopian number gets an exact lookup. Anything else (a name,
  // partial digits) falls through to the search further down.
  const normalizedPhone = normalizePhoneNumber(cleanedDigits);

  if (normalizedPhone) {
    // Fast O(1) Unique Index Lookup on (gym_id, phone)
    const [targetUser] = await connection
      .select({
        id: members.id,
        name: members.name,
        phoneNumber: members.phoneNumber,
        email: members.email,
        photoUrl: members.photoUrl,
        status: members.status,
        isDeleted: members.isDeleted,
      })
      .from(members)
      .where(
        and(eq(members.gymId, gymId), eq(members.phoneNumber, normalizedPhone)),
      );

    // 1. NOT_FOUND State
    if (!targetUser) {
      return {
        ok: true as const,
        data: {
          type: "PHONE_MATCH" as const,
          state: "NOT_FOUND" as const,
          searchedPhone: normalizedPhone,
          availableActions: ["ENROLL"],
        },
        status: 200 as ContentfulStatusCode,
      };
    }

    const memberSummary: OmnibarMemberSummary = {
      id: targetUser.id,
      name: targetUser.name,
      phoneNumber: targetUser.phoneNumber,
      email: targetUser.email,
      photoUrl: targetUser.photoUrl,
      status: targetUser.status,
      isDeleted: targetUser.isDeleted,
    };

    const memberSubs = await connection
      .select({
        id: memberships.id,
        planId: memberships.planId,
        planName: membershipPlans.name,
        startDate: memberships.startDate,
        endDate: memberships.endDate,
        status: memberships.status,
      })
      .from(memberships)
      .leftJoin(membershipPlans, eq(memberships.planId, membershipPlans.id))
      .where(
        and(
          eq(memberships.gymId, gymId),
          eq(memberships.memberId, targetUser.id),
          eq(memberships.isDeleted, false),
        ),
      );

    const desk = omnibarState(targetUser, memberSubs, new Date());
    return {
      ok: true as const,
      data: toPhoneCard(memberSummary, desk),
      status: 200 as ContentfulStatusCode,
    };
  }

  // -------------------------------------------------------------
  // Name / Disambiguation Search Branch (Batched O(1) DB Trips)
  // -------------------------------------------------------------
  const partialDigits = cleanedDigits.replace(/^\+?251|^0/, "");
  const safeNameQuery = escapeSqlLikePattern(trimmed);
  const searchFilter =
    partialDigits.length >= 3
      ? or(
          ilike(members.name, `%${safeNameQuery}%`),
          like(members.phoneNumber, `%${partialDigits}%`),
        )
      : ilike(members.name, `%${safeNameQuery}%`);

  const candidateUsers = await connection
    .select({
      id: members.id,
      name: members.name,
      phoneNumber: members.phoneNumber,
      photoUrl: members.photoUrl,
      status: members.status,
      isDeleted: members.isDeleted,
    })
    .from(members)
    .where(and(eq(members.gymId, gymId), searchFilter))
    .orderBy(asc(members.name), desc(members.createdAt))
    .limit(limit);

  if (candidateUsers.length === 0) {
    return {
      ok: true as const,
      data: {
        type: "NAME_MATCH" as const,
        query: trimmed,
        totalFound: 0,
        candidates: [],
      },
      status: 200 as ContentfulStatusCode,
    };
  }

  const candidateSubs = await connection
    .select({
      memberId: memberships.memberId,
      id: memberships.id,
      planId: memberships.planId,
      planName: membershipPlans.name,
      startDate: memberships.startDate,
      endDate: memberships.endDate,
      status: memberships.status,
    })
    .from(memberships)
    .leftJoin(membershipPlans, eq(memberships.planId, membershipPlans.id))
    .where(
      and(
        eq(memberships.gymId, gymId),
        inArray(
          memberships.memberId,
          candidateUsers.map((c) => c.id),
        ),
        eq(memberships.isDeleted, false),
      ),
    );
  const subsByMember = Map.groupBy(candidateSubs, (sub) => sub.memberId);

  const now = new Date();
  const candidates = candidateUsers.map((candidate) =>
    toCandidateCard(
      candidate,
      omnibarState(candidate, subsByMember.get(candidate.id) ?? [], now),
    ),
  );

  return {
    ok: true as const,
    data: {
      type: "NAME_MATCH" as const,
      query: trimmed,
      totalFound: candidates.length,
      candidates,
    },
    status: 200 as ContentfulStatusCode,
  };
};
