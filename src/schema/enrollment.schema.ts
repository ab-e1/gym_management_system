import { z } from "zod";
import { phoneSchema, emailSchema } from "./common.schema.ts";
import { salePaymentSchema } from "./payment.schema.ts";

export const enrollmentSchema = z.object({
  planId: z.string().uuid("Invalid plan ID UUID"),
  userData: z.object({
    name: z.string().trim().min(1, "name cannot be empty"),
    phoneNumber: phoneSchema,
    email: emailSchema.optional(),
  }),
  paymentData: salePaymentSchema,
});

export type EnrollmentInput = z.infer<typeof enrollmentSchema>;
