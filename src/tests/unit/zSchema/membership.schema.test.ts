import { describe, test, expect } from "bun:test";
import {
  purchaseMembershipSchema,
  updateMembershipStatusSchema,
  membershipQuerySchema,
} from "../../../schema/membership.schema.ts";

describe("membership Zod schema unit tests", () => {
  const validUserUUID = "a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11";
  const validPlanUUID = "b0eebc99-9c0b-4ef8-bb6d-6bb9bd380a22";

  describe("purchaseMembershipSchema", () => {
    const validPurchase = {
      memberId: validUserUUID,
      planId: validPlanUUID,
      paymentData: { paymentMethod: "cash" },
    };

    test("should pass with a member, a plan and a payment", () => {
      const result = purchaseMembershipSchema.safeParse(validPurchase);
      expect(result.success).toBe(true);
    });

    test("should drop a client-chosen startDate (the server decides the start)", () => {
      const result = purchaseMembershipSchema.safeParse({
        ...validPurchase,
        startDate: "2026-10-01T00:00:00.000Z",
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect("startDate" in result.data).toBe(false);
      }
    });

    test("should fail without paymentData (a sale always records its payment)", () => {
      const result = purchaseMembershipSchema.safeParse({
        memberId: validUserUUID,
        planId: validPlanUUID,
      });
      expect(result.success).toBe(false);
    });

    test("should fail for an unknown payment method", () => {
      const result = purchaseMembershipSchema.safeParse({
        ...validPurchase,
        paymentData: { paymentMethod: "crypto" },
      });
      expect(result.success).toBe(false);
    });

    test("should fail if memberId is not a valid UUID", () => {
      const result = purchaseMembershipSchema.safeParse({
        ...validPurchase,
        memberId: "invalid-user-uuid",
      });
      expect(result.success).toBe(false);
    });

    test("should fail if planId is not a valid UUID", () => {
      const result = purchaseMembershipSchema.safeParse({
        ...validPurchase,
        planId: "123456",
      });
      expect(result.success).toBe(false);
    });

    test("should fail if memberId is missing", () => {
      const { memberId: _memberId, ...withoutMember } = validPurchase;
      const result = purchaseMembershipSchema.safeParse(withoutMember);
      expect(result.success).toBe(false);
    });

    test("should fail if planId is missing", () => {
      const { planId: _planId, ...withoutPlan } = validPurchase;
      const result = purchaseMembershipSchema.safeParse(withoutPlan);
      expect(result.success).toBe(false);
    });
  });

  describe("updateMembershipStatusSchema", () => {
    test("should pass for valid status: active", () => {
      const result = updateMembershipStatusSchema.safeParse({
        status: "active",
      });
      expect(result.success).toBe(true);
    });

    test("should pass for valid status: expired", () => {
      const result = updateMembershipStatusSchema.safeParse({
        status: "expired",
      });
      expect(result.success).toBe(true);
    });

    test("should pass for valid status: cancelled", () => {
      const result = updateMembershipStatusSchema.safeParse({
        status: "cancelled",
      });
      expect(result.success).toBe(true);
    });

    test("should fail for unrecognized status value", () => {
      const result = updateMembershipStatusSchema.safeParse({
        status: "unknown_status",
      });
      expect(result.success).toBe(false);
    });
  });

  describe("membershipQuerySchema", () => {
    test("should pass and assign default page 1 and limit 10", () => {
      const result = membershipQuerySchema.safeParse({});
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.page).toBe(1);
        expect(result.data.limit).toBe(10);
      }
    });

    test("should coerce string numbers for page and limit", () => {
      const result = membershipQuerySchema.safeParse({
        page: "2",
        limit: "25",
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.page).toBe(2);
        expect(result.data.limit).toBe(25);
      }
    });

    test("should fail if page is 0 or negative", () => {
      const result = membershipQuerySchema.safeParse({
        page: 0,
      });
      expect(result.success).toBe(false);
    });

    test("should fail if limit exceeds 100", () => {
      const result = membershipQuerySchema.safeParse({
        limit: 150,
      });
      expect(result.success).toBe(false);
    });

    test("should pass with optional valid status and valid userId query", () => {
      const result = membershipQuerySchema.safeParse({
        status: "active",
        userId: validUserUUID,
      });
      expect(result.success).toBe(true);
    });

    test("should fail if userId query is an invalid UUID", () => {
      const result = membershipQuerySchema.safeParse({
        userId: "invalid-uuid",
      });
      expect(result.success).toBe(false);
    });
  });
});
