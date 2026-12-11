import type { Context } from "hono";
import * as memberServices from "../services/users/member.service.ts";
import { failure, success } from "../utils/response";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { isValidUUID } from "../utils/helpers.ts";

export const createMember = async (c: Context) => {
  const body = c.get("validData");
  const gymId = c.get("gymId");
  const result = await memberServices.createMember(gymId, body);

  if (!result.ok) {
    return failure(c, result.error, result.status);
  }
  return success(c, result.data, result.status);
};

export const getMemberById = async (c: Context) => {
  const id = c.req.param("id");
  const gymId = c.get("gymId");

  if (!isValidUUID(id)) {
    return failure(
      c,
      {
        code: "BAD_REQUEST",
        message: "A valid member UUID is required",
      },
      400 as ContentfulStatusCode,
    );
  }

  const result = await memberServices.getMemberById(gymId, id);
  if (!result.ok) {
    return failure(c, result.error, result.status);
  }
  return success(c, result.data, result.status);
};

export const getAllMembers = async (c: Context) => {
  const { page, limit, search } = c.get("validData");
  const gymId = c.get("gymId");

  const result = await memberServices.getAllMembers(gymId, page, limit, search);

  return success(c, result.data, result.status, {
    pagination: result.pagination,
  });
};

export const updateMember = async (c: Context) => {
  const id = c.req.param("id");
  const body = await c.get("validData");
  const gymId = c.get("gymId");

  if (!isValidUUID(id)) {
    return failure(
      c,
      {
        code: "BAD_REQUEST",
        message: "A valid member UUID is required",
      },
      400 as ContentfulStatusCode,
    );
  }

  const result = await memberServices.updateMember(gymId, id, body);

  if (!result.ok) {
    return failure(c, result.error, result.status);
  }
  return success(c, result.data, result.status);
};

export const archiveMember = async (c: Context) => {
  const id = c.req.param("id");
  const gymId = c.get("gymId");
  if (!isValidUUID(id)) {
    return failure(
      c,
      {
        code: "BAD_REQUEST",
        message: "A valid member UUID is required",
      },
      400 as ContentfulStatusCode,
    );
  }
  const result = await memberServices.archiveMember(gymId, id);
  if (!result.ok) {
    return failure(c, result.error, result.status);
  }
  return success(c, result.data.message, result.status);
};
export const unArchiveMember = async (c: Context) => {
  const id = c.req.param("id");
  const gymId = c.get("gymId");
  if (!isValidUUID(id)) {
    return failure(
      c,
      {
        code: "BAD_REQUEST",
        message: "A valid member UUID is required",
      },
      400 as ContentfulStatusCode,
    );
  }
  const result = await memberServices.restoreMember(gymId, id);
  if (!result.ok) {
    return failure(c, result.error, result.status);
  }
  return success(c, result.data.message, result.status);
};
