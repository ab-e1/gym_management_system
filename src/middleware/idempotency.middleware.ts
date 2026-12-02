import { createMiddleware } from "hono/factory";
import { z } from "zod";
import { failure } from "../utils/response.ts";

type Env = { Variables: { idempotencyKey: string } };

const idempotencyKeySchema = z.uuid();

/**
 * Requires an `Idempotency-Key` header (a UUID the client makes once per sale
 * attempt and resends on every retry), so a retried sale is never sold twice.
 * It is a header, not a body field: it describes the attempt, not the sale.
 */
export const requireIdempotencyKey = createMiddleware<Env>(async (c, next) => {
  const parsed = idempotencyKeySchema.safeParse(c.req.header("Idempotency-Key"));
  if (!parsed.success) {
    return failure(
      c,
      {
        code: "INPUT_VALIDATION_ERROR",
        message: "Idempotency-Key header must be a UUID",
      },
      400,
    );
  }
  c.set("idempotencyKey", parsed.data);
  await next();
});
