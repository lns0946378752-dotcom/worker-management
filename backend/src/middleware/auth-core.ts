import type { NextFunction, Request, Response } from "express";

import type { UserRole } from "../models/index.js";
import { isActiveAccount, type AccessState } from "../services/access-policy.js";
import { HttpError } from "../utils/http-error.js";
import { verifyAccessToken } from "../utils/access-token.js";

export type AccessLoader = (userId: string) => Promise<AccessState | null>;

/**
 * Role, approval status and company/list permissions are re-read from the database on every request.
 * Nothing about them is trusted from the JWT, so demotions, locks and revocations apply immediately.
 */
export function createAuthenticate(loadAccess: AccessLoader) {
  return async function authenticate(request: Request, _response: Response, next: NextFunction) {
    const authorization = request.header("authorization");
    const token = authorization?.match(/^Bearer\s+(.+)$/i)?.[1].trim();

    if (!token) {
      next(new HttpError(401, "Vui lòng đăng nhập để tiếp tục."));
      return;
    }

    let userId: string;
    try {
      userId = verifyAccessToken(token).sub;
    } catch (error) {
      next(error instanceof HttpError ? error : new HttpError(401, "Phiên đăng nhập không hợp lệ hoặc đã hết hạn."));
      return;
    }

    try {
      const access = await loadAccess(userId);
      if (!access || access.deletedAt) {
        next(new HttpError(401, "Tài khoản không còn tồn tại. Vui lòng đăng nhập lại."));
        return;
      }

      if (!isActiveAccount(access)) {
        next(new HttpError(403, "Tài khoản chưa được duyệt, đã bị từ chối, bị khóa hoặc không có vai trò hợp lệ."));
        return;
      }

      request.auth = access;
      next();
    } catch (error) {
      next(error);
    }
  };
}

export function requireRole(...allowedRoles: UserRole[]) {
  return (request: Request, _response: Response, next: NextFunction) => {
    if (!request.auth) {
      next(new HttpError(401, "Vui lòng đăng nhập để tiếp tục."));
      return;
    }

    if (!allowedRoles.includes(request.auth.role as UserRole)) {
      next(new HttpError(403, "Tài khoản của bạn không có quyền thực hiện thao tác này."));
      return;
    }

    next();
  };
}
