import { z } from "zod";
import { paymentMethodEnum } from "../db/schema";

export const salePaymentSchema = z.object({
  paymentMethod: z.enum(paymentMethodEnum.enumValues),
  referenceCode: z.string().trim().min(1).optional(),
});

export type SalePayment = z.infer<typeof salePaymentSchema>;
