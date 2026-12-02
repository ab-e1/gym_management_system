import type { Context } from "hono";
import { failure, success } from "../utils/response.ts";
import * as membershipServices from "../services/membership.service.ts";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { isValidUUID } from "../utils/helpers.ts";

export const purchaseMembership = async (c: Context) => {
  const { memberId, planId, paymentData } = c.get("validData");
  const idempotencyKey = c.get("idempotencyKey");
  const gymId = c.get("gymId");
  const user = c.get("user");

  if (!user) {
    return failure(
      c,
      { code: "UN_AUTHORIZED", message: "User session required" },
      401,
    );
  }

  const staffId = user.id;

  const result = await membershipServices.purchaseMembership(
    gymId,
    staffId,
    memberId,
    planId,
    paymentData,
    idempotencyKey,
  );
  if (!result.ok) {
    return failure(c, result.error, result.status);
  }
  return success(c, result.data, result.status);
};

export const getAllMemberships = async (c: Context) => {
  const gymId = c.get("gymId");
  const query = c.get("validData");
  const result = await membershipServices.getAllMemberships(
    gymId,
    query.page,
    query.limit,
    query.status,
    query.userId,
  );

  return success(c, result.data, result.status, {
    pagination: result.pagination,
  });
};

export const getMembershipById = async (c: Context) => {
  const gymId = c.get("gymId");
  const id = c.req.param("id");

  if (!isValidUUID(id)) {
    return failure(
      c,
      { code: "BAD_REQUEST", message: "A valid membership UUID is required" },
      400 as ContentfulStatusCode,
    );
  }

  const result = await membershipServices.getMembershipById(gymId, id);
  if (!result.ok) {
    return failure(c, result.error, result.status);
  }
  return success(c, result.data, result.status);
};

export const updateMembershipStatus = async (c: Context) => {
  const gymId = c.get("gymId");
  const id = c.req.param("id");
  const body = c.get("validData");

  if (!isValidUUID(id)) {
    return failure(
      c,
      { code: "BAD_REQUEST", message: "A valid membership UUID is required" },
      400 as ContentfulStatusCode,
    );
  }

  const result = await membershipServices.updateMembershipStatus(
    gymId,
    id,
    body.status,
  );

  if (!result.ok) {
    return failure(c, result.error, result.status);
  }
  return success(c, result.data, result.status);
};

export const deleteMembershipToggle = async (c: Context) => {
  const gymId = c.get("gymId");
  const id = c.req.param("id");

  if (!isValidUUID(id)) {
    return failure(
      c,
      { code: "BAD_REQUEST", message: "A valid membership UUID is required" },
      400 as ContentfulStatusCode,
    );
  }

  const result = await membershipServices.deleteMembershipToggle(gymId, id);
  if (!result.ok) {
    return failure(c, result.error, result.status);
  }
  return success(c, result.data, result.status);
};
