import { Hono } from "hono";
import * as membershipController from "../controllers/membership.controller.ts";
import { requiredAuth, requiredRole } from "../middleware/auth.middleware";
import { validate } from "../middleware/validate.middleware.ts";
import { requireIdempotencyKey } from "../middleware/idempotency.middleware.ts";
import {
  membershipQuerySchema,
  purchaseMembershipSchema,
  voidMembershipSchema,
} from "../schema/membership.schema";

const membershipRoute = new Hono();

membershipRoute.use("*", requiredAuth);

membershipRoute.get(
  "/",
  requiredRole("owner", "admin", "staff"),
  validate(membershipQuerySchema, "query"),
  membershipController.getAllMemberships,
);

membershipRoute.get(
  "/:id",
  requiredRole("owner", "admin", "staff"),
  membershipController.getMembershipById,
);

membershipRoute.post(
  "/",
  requiredRole("owner", "admin", "staff"),
  requireIdempotencyKey,
  validate(purchaseMembershipSchema),
  membershipController.purchaseMembership,
);

membershipRoute.patch(
  "/:id/void",
  requiredRole("owner", "admin"),
  validate(voidMembershipSchema),
  membershipController.voidMembership,
);

export default membershipRoute;
