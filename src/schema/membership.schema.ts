import { z } from "zod";
import { salePaymentSchema } from "./payment.schema";

export const purchaseMembershipSchema = z.object({
  memberId: z.string().uuid("userId must be a valid uuid string"),
  planId: z.string().uuid("planId must be a valid uuid string"),
  paymentData: salePaymentSchema,
});
export const membershipQuerySchema = z.object({
  page: z.coerce.number().int().positive("page must be >= 1").default(1),
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(100, "limit cannot exceed 100")
    .default(10),
  status: z.enum(["active", "expired", "voided"]).optional(),
  userId: z.string().uuid("userId must be a valid UUID").optional(),
});

export const voidMembershipSchema = z.object({
  voidReason: z.string().trim().min(1, "A reason for the void is required"),
});
