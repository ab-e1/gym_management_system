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
  requiredRole("owner", "staff"),
  validate(membershipQuerySchema, "query"),
  membershipController.getAllMemberships,
);

membershipRoute.get(
  "/:id",
  requiredRole("owner", "staff"),
  membershipController.getMembershipById,
);

membershipRoute.post(
  "/",
  requiredRole("owner", "staff"),
  requireIdempotencyKey,
  validate(purchaseMembershipSchema),
  membershipController.purchaseMembership,
);

membershipRoute.patch(
  "/:id/void",
  requiredRole("owner"),
  validate(voidMembershipSchema),
  membershipController.voidMembership,
);

export default membershipRoute;
