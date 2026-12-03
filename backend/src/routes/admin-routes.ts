import { Router, type RequestHandler, type Request } from "express";

import { validateBody, validateQuery } from "../middleware/validate.js";
import { canManageAccounts, type AccessState } from "../services/access-policy.js";
import { HttpError } from "../utils/http-error.js";
import { adminRoleSchema, adminStatusSchema, adminUserListQuerySchema, uuidParam } from "../validators/schemas.js";

export type AdminOverview = {
  workers: { total: number; newToday: number; todayDate: string };
  accounts: { pending: number; active: number };
  companies: number;
};

export type AdminService = {
  overview(): Promise<AdminOverview>;
  listUsers(status?: string): Promise<unknown[]>;
  listAuditLogs(): Promise<unknown[]>;
  applyChange(actor: AccessState, targetId: string, change: { status?: "approved" | "rejected" | "disabled"; role?: string }): Promise<unknown>;
  deleteAccount(actor: AccessState, targetId: string): Promise<unknown>;
  grantWorkerList(actor: AccessState, userId: string): Promise<unknown>;
  revokeWorkerList(actor: AccessState, userId: string): Promise<unknown>;
};

function param(request: Request, name: string): string {
  const parsed = uuidParam.safeParse(request.params[name]);
  if (!parsed.success) throw new HttpError(400, "Mã định danh trên đường dẫn không hợp lệ.");
  return parsed.data.toLowerCase();
}

const requireAdmin: RequestHandler = (request, _response, next) => {
  if (!request.auth || !canManageAccounts(request.auth)) {
    next(new HttpError(403, "Chỉ quản trị viên mới được sử dụng chức năng này."));
    return;
  }
  next();
};

/**
 * @openapi
 * /admin/users:
 *   get:
 *     summary: List accounts (Admin only)
 *     tags: [Admin]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Accounts with status, role and worker-list grant }
 *       403: { description: Approved active Admin required }
 *       503: { description: Database migration 001 has not been applied }
 */
export function createAdminRouter(deps: { authenticate: RequestHandler; service: AdminService }) {
  const { service } = deps;
  const router = Router();
  router.use(deps.authenticate, requireAdmin);

  router.get("/overview", async (_request, response) => {
    response.setHeader("Cache-Control", "private, no-store");
    response.json(await service.overview());
  });

  router.get("/users", validateQuery(adminUserListQuerySchema), async (request, response) => {
    const status = (request.validatedQuery as { status?: string }).status;
    response.setHeader("Cache-Control", "private, no-store");
    response.json({ items: await service.listUsers(status) });
  });

  router.patch("/users/:id/status", validateBody(adminStatusSchema), async (request, response) => {
    response.json(await service.applyChange(request.auth!, param(request, "id"), request.body));
  });

  router.patch("/users/:id/role", validateBody(adminRoleSchema), async (request, response) => {
    response.json(await service.applyChange(request.auth!, param(request, "id"), { role: request.body.role }));
  });

  router.delete("/users/:id", async (request, response) => {
    response.json(await service.deleteAccount(request.auth!, param(request, "id")));
  });

  router.put("/users/:id/worker-list-grant", async (request, response) => {
    response.json(await service.grantWorkerList(request.auth!, param(request, "id")));
  });

  router.delete("/users/:id/worker-list-grant", async (request, response) => {
    response.json(await service.revokeWorkerList(request.auth!, param(request, "id")));
  });

  router.get("/audit-logs", async (_request, response) => {
    response.json({ items: await service.listAuditLogs() });
  });

  return router;
}
