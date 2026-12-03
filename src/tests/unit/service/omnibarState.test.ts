import { describe, test, expect } from "bun:test";
import {
  omnibarState,
  type OmnibarState,
  type OmnibarMembershipRow,
} from "../../../services/omnibarSearch.service.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const now = new Date("2026-12-02T12:00:00Z");
const daysFromNow = (days: number) => new Date(now.getTime() + days * DAY_MS);

const membership = (
  planName: string,
  startDay: number,
  endDay: number,
  status: OmnibarMembershipRow["status"] = "active",
): OmnibarMembershipRow => ({
  id: `${planName}-id`,
  planId: `${planName}-plan`,
  planName,
  startDate: daysFromNow(startDay),
  endDate: daysFromNow(endDay),
  status,
});

const activeMember = { status: "active" as const, isDeleted: false };

describe("omnibarState", () => {
  describe("member status comes first", () => {
    test("a banned member is BANNED_OR_SUSPENDED even with a running membership", () => {
      const result = omnibarState(
        { status: "banned", isDeleted: false },
        [membership("Silver", -20, 10)],
        now,
      );
      expect(result).toEqual({ state: "BANNED_OR_SUSPENDED" });
    });

    test("a banned archived member is BANNED_OR_SUSPENDED, not ARCHIVED", () => {
      const result = omnibarState({ status: "banned", isDeleted: true }, [], now);
      expect(result).toEqual({ state: "BANNED_OR_SUSPENDED" });
    });

    test("an archived member is ARCHIVED even with a running membership", () => {
      const result = omnibarState(
        { status: "active", isDeleted: true },
        [membership("Silver", -20, 10)],
        now,
      );
      expect(result).toEqual({ state: "ARCHIVED" });
    });
  });

  describe("ACTIVE", () => {
    test("a running membership counts days to its own end", () => {
      const silver = membership("Silver", -20, 10);
      expect(omnibarState(activeMember, [silver], now)).toEqual({
        state: "ACTIVE",
        membership: silver,
        daysRemaining: 10,
        paidUntil: daysFromNow(10),
      });
    });

    test("a stacked renewal is not the current plan; paidUntil covers it", () => {
      const silver = membership("Silver", -20, 10);
      const gold = membership("Gold", 10, 40);
      const expected: OmnibarState = {
        state: "ACTIVE",
        membership: silver,
        daysRemaining: 10,
        paidUntil: daysFromNow(40),
      };
      // The database returns newest end date first; the rule must not rely on it.
      expect(omnibarState(activeMember, [gold, silver], now)).toEqual(expected);
      expect(omnibarState(activeMember, [silver, gold], now)).toEqual(expected);
    });

    test("a membership is running on its first and last moment", () => {
      const startsNow = membership("Silver", 0, 30);
      const endsNow = membership("Silver", -30, 0);
      expect(omnibarState(activeMember, [startsNow], now).state).toBe("ACTIVE");
      expect(omnibarState(activeMember, [endsNow], now).state).toBe("ACTIVE");
    });

    test("at the handover moment, the plan ending now is shown, in any order", () => {
      const silver = membership("Silver", -30, 0);
      const gold = membership("Gold", 0, 30);
      for (const order of [[silver, gold], [gold, silver]]) {
        const result = omnibarState(activeMember, order, now);
        expect(result.state === "ACTIVE" && result.membership).toBe(silver);
      }
    });

    test("an inactive member with a running membership is ACTIVE", () => {
      const silver = membership("Silver", -20, 10);
      const result = omnibarState(
        { status: "inactive", isDeleted: false },
        [silver],
        now,
      );
      expect(result.state).toBe("ACTIVE");
    });
  });

  describe("not running now", () => {
    test("a cancelled current plan with a stacked future one is not ACTIVE", () => {
      const result = omnibarState(
        activeMember,
        [membership("Silver", -20, 10, "cancelled"), membership("Gold", 10, 40)],
        now,
      );
      expect(result).toEqual({ state: "NO_MEMBERSHIP" });
    });

    test("with nothing running, the last ended membership is shown, not the future one", () => {
      const bronze = membership("Bronze", -60, -30, "expired");
      const result = omnibarState(
        activeMember,
        [
          membership("Gold", 10, 40),
          membership("Silver", -20, 10, "cancelled"),
          bronze,
        ],
        now,
      );
      expect(result).toEqual({
        state: "EXPIRED",
        membership: bronze,
        daysExpired: 30,
      });
    });

    test("a cancelled membership alone is NO_MEMBERSHIP, not EXPIRED", () => {
      const result = omnibarState(
        activeMember,
        [membership("Silver", -20, 10, "cancelled")],
        now,
      );
      expect(result).toEqual({ state: "NO_MEMBERSHIP" });
    });

    test("EXPIRED shows the latest ended membership, skipping cancelled ones", () => {
      // Silver ended but the expiry job has not flipped its status yet.
      const silver = membership("Silver", -50, -20, "active");
      const result = omnibarState(
        activeMember,
        [
          membership("Bronze", -90, -60, "expired"),
          // Cancelled, and it ended after Silver: it still must not be shown.
          membership("Gold", -30, -5, "cancelled"),
          silver,
        ],
        now,
      );
      expect(result).toEqual({
        state: "EXPIRED",
        membership: silver,
        daysExpired: 20,
      });
    });

    test("a membership staff marked expired is not ACTIVE inside its dates", () => {
      const silver = membership("Silver", -20, 10, "expired");
      expect(omnibarState(activeMember, [silver], now)).toEqual({
        state: "EXPIRED",
        membership: silver,
        daysExpired: 0,
      });
    });

    test("no memberships is NO_MEMBERSHIP", () => {
      expect(omnibarState(activeMember, [], now)).toEqual({
        state: "NO_MEMBERSHIP",
      });
    });
  });
});
