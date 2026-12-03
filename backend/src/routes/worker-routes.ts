import { Router, type RequestHandler, type Request } from "express";

import { validateBody, validateQuery } from "../middleware/validate.js";
import {
  canCreateWorker,
  canDeleteWorker,
  canListAssignableSales,
  canManageNvvpAssignment,
  canModifyWorker,
  canReadWorkerDetail,
  canViewWorkerList,
  resolveWorkerListScope,
  type WorkerListScope,
  type WorkerRecordScope,
} from "../services/access-policy.js";
import { HttpError } from "../utils/http-error.js";
import {
  parseIdCardSide,
  readUploadedIdCard,
  validateIdCardPayload,
  type IdCardMimeType,
  type IdCardSide,
} from "../utils/id-card-storage.js";
import { listQuerySchema, uuidParam, workerProfileSchema, type ListQuery, type WorkerProfileInput } from "../validators/schemas.js";

export type WorkerListFilters = {
  search?: string;
  companyId?: string;
  centerName?: string;
  saleUserId?: string;
  nvvpUserId?: string;
  unassigned?: boolean;
  createdDate?: string;
};

export type IdCardMetadata = {
  hasImage: boolean;
  mimeType: IdCardMimeType;
  sizeBytes: number;
  uploadedAt: unknown;
};

export type WorkerIdCardsStatus = {
  front: IdCardMetadata | null;
  back: IdCardMetadata | null;
};

export type WorkerService = {
  list(scope: WorkerListScope, page: number, pageSize: number, filters?: WorkerListFilters): Promise<{ items: unknown[]; total: number }>;
  listSales(): Promise<{ id: string; fullName: string; email: string }[]>;
  listNvvps(): Promise<{ id: string; fullName: string; email: string }[]>;
  listAssignees(): Promise<{ id: string; fullName: string; email: string; role: "sale" | "nvvp" }[]>;
  getScope(id: string): Promise<WorkerRecordScope | null>;
  getById(id: string): Promise<unknown | null>;
  create(createdBy: string, input: WorkerProfileInput, saleUserId: string | null, nvvpUserId?: string | null): Promise<{ id: string }>;
  /** undefined keeps the stored value; null clears it. */
  update(
    id: string,
    input: WorkerProfileInput,
    saleUserId: string | null | undefined,
    nvvpUserId?: string | null | undefined
  ): Promise<void>;
  /** True only for an existing, approved, non-deleted account whose role is sale. */
  isAssignableSale(userId: string): Promise<boolean>;
  /** True only for an existing, approved, non-deleted account whose role is nvvp. */
  isAssignableNvvp(userId: string): Promise<boolean>;
  softDelete(id: string): Promise<void>;
  getIdCardsStatus(workerId: string): Promise<WorkerIdCardsStatus>;
  getIdCardFile(workerId: string, side: IdCardSide): Promise<{ buffer: Buffer; mimeType: IdCardMimeType; sizeBytes: number } | null>;
  saveIdCard(
    workerId: string,
    side: IdCardSide,
    input: { buffer: Buffer; mimeType: IdCardMimeType; sizeBytes: number; sha256: string; uploadedBy: string },
    options?: { rootDir?: string; unlinkFn?: (targetPath: string) => Promise<void> }
  ): Promise<IdCardMetadata>;
};

function workerId(request: Request): string {
  const parsed = uuidParam.safeParse(request.params.id);
  if (!parsed.success) throw new HttpError(400, "Mã hồ sơ không hợp lệ.");
  return parsed.data.toLowerCase();
}

const forbidden = () => new HttpError(403, "Tài khoản của bạn không có quyền thực hiện thao tác này.");

/** Only Admin and granted NVVP may name an active approved Sale or clear/keep it. */
async function resolveSaleUserId(
  input: WorkerProfileInput,
  service: WorkerService
): Promise<string | null | undefined> {
  if (input.saleUserId === undefined) return undefined;
  if (input.saleUserId === null) return null;
  const saleUserId = input.saleUserId.toLowerCase();
  if (!(await service.isAssignableSale(saleUserId))) {
    throw new HttpError(400, "Sale phụ trách phải là tài khoản Sale đã được duyệt và đang hoạt động.");
  }
  return saleUserId;
}

/** Only Admin may name an active approved NVVP or clear/keep it. */
async function resolveNvvpUserId(
  input: WorkerProfileInput,
  service: WorkerService
): Promise<string | null | undefined> {
  if (input.nvvpUserId === undefined) return undefined;
  if (input.nvvpUserId === null) return null;
  const nvvpUserId = input.nvvpUserId.toLowerCase();
  if (!(await service.isAssignableNvvp(nvvpUserId))) {
    throw new HttpError(400, "NVVP phụ trách phải là tài khoản NVVP đã được duyệt và đang hoạt động.");
  }
  return nvvpUserId;
}

const SINGLE_OWNER_ERROR_MESSAGE = "Mỗi hồ sơ chỉ được phân công tối đa một người phụ trách (Sale hoặc NVVP).";

/**
 * @openapi
 * /workers:
 *   get:
 *     summary: List worker profiles (Admin and granted NVVP see all; Sale sees assigned profiles)
 *     tags: [Workers]
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: page, schema: { type: integer, minimum: 1 } }
 *       - { in: query, name: pageSize, schema: { type: integer, minimum: 1, maximum: 100 } }
 *       - { in: query, name: search, schema: { type: string } }
 *       - { in: query, name: companyId, schema: { type: string, format: uuid } }
 *       - { in: query, name: centerName, schema: { type: string } }
 *       - { in: query, name: saleUserId, schema: { type: string, format: uuid } }
 *     responses:
 *       200: { description: Non-sensitive summary fields within the caller's scope }
 *       403: { description: Ungranted NVVP or inactive account }
 *       503: { description: Database migration 001 has not been applied }
 * /workers/sales:
 *   get:
 *     summary: List active Sale accounts for filtering and assignment (Admin and granted NVVP only)
 *     tags: [Workers]
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Active approved Sale accounts }
 *       403: { description: Sale, ungranted NVVP, or inactive account }
 */
export function createWorkerRouter(deps: { authenticate: RequestHandler; service: WorkerService }) {
  const { service } = deps;
  const router = Router();
  router.use(deps.authenticate);

  router.get("/", validateQuery(listQuerySchema), async (request, response) => {
    const auth = request.auth!;
    const { page, pageSize, search, companyId, centerName, saleUserId, nvvpUserId, unassigned, createdDate, scope: requestedScope } =
      request.validatedQuery as ListQuery;
    if (!canViewWorkerList(auth, auth, requestedScope)) throw forbidden();

    const scope = resolveWorkerListScope(auth, auth, requestedScope);
    const filters: WorkerListFilters = {
      ...(search ? { search } : {}),
      ...(companyId ? { companyId: companyId.toLowerCase() } : {}),
      ...(centerName ? { centerName } : {}),
      ...(scope === null && saleUserId ? { saleUserId: saleUserId.toLowerCase() } : {}),
      ...(scope === null && nvvpUserId ? { nvvpUserId: nvvpUserId.toLowerCase() } : {}),
      ...(scope === null && unassigned === true ? { unassigned: true } : {}),
      ...(createdDate ? { createdDate } : {}),
    };
    const result = await service.list(scope, page, pageSize, filters);
    response.json({
      items: result.items,
      pagination: { page, pageSize, totalItems: result.total, totalPages: Math.max(1, Math.ceil(result.total / pageSize)) },
    });
  });

  router.get("/sales", async (request, response) => {
    const auth = request.auth!;
    if (!canListAssignableSales(auth, auth)) throw forbidden();

    response.setHeader("Cache-Control", "private, no-store");
    response.json({ items: await service.listSales() });
  });

  router.get("/assignees", async (request, response) => {
    const auth = request.auth!;
    if (!canListAssignableSales(auth, auth)) throw forbidden();

    response.setHeader("Cache-Control", "private, no-store");
    response.json({ items: await service.listAssignees() });
  });

  router.get("/nvvps", async (request, response) => {
    const auth = request.auth!;
    if (!canManageNvvpAssignment(auth)) throw forbidden();

    response.setHeader("Cache-Control", "private, no-store");
    response.json({ items: await service.listNvvps() });
  });

  router.post("/", validateBody(workerProfileSchema), async (request, response) => {
    const auth = request.auth!;
    if (!canCreateWorker(auth)) throw forbidden();

    if (!canManageNvvpAssignment(auth) && request.body.nvvpUserId !== undefined) {
      if (auth.role !== "nvvp") {
        throw forbidden();
      }
      if (request.body.nvvpUserId !== null && request.body.nvvpUserId.toLowerCase() !== auth.id.toLowerCase()) {
        throw forbidden();
      }
    }

    let saleUserId: string | null = null;
    let nvvpUserId: string | null = null;

    if (auth.role === "admin") {
      if (request.body.saleUserId && request.body.nvvpUserId) {
        throw new HttpError(400, SINGLE_OWNER_ERROR_MESSAGE);
      }
      saleUserId = (await resolveSaleUserId(request.body, service)) ?? null;
      nvvpUserId = (await resolveNvvpUserId(request.body, service)) ?? null;
    } else if (auth.role === "sale") {
      saleUserId = auth.id;
      nvvpUserId = null;
    } else if (auth.role === "nvvp") {
      if (canListAssignableSales(auth, auth)) {
        if (request.body.saleUserId && request.body.nvvpUserId) {
          throw new HttpError(400, SINGLE_OWNER_ERROR_MESSAGE);
        }
        const resolvedSale = (await resolveSaleUserId(request.body, service)) ?? null;
        if (resolvedSale) {
          saleUserId = resolvedSale;
          nvvpUserId = null;
        } else {
          saleUserId = null;
          nvvpUserId = auth.id;
        }
      } else {
        saleUserId = null;
        nvvpUserId = auth.id;
      }
    }

    const created = await service.create(auth.id, request.body, saleUserId, nvvpUserId);
    response.status(201).json(created);
  });

  router.get("/:id", async (request, response) => {
    const auth = request.auth!;
    if (!canViewWorkerList(auth, auth)) throw forbidden();

    const id = workerId(request);
    const scope = await service.getScope(id);
    if (!scope) {
      if (canReadWorkerDetail(auth, auth, { saleUserId: null, nvvpUserId: null })) {
        throw new HttpError(404, "Không tìm thấy hồ sơ người lao động.");
      }
      throw forbidden();
    }
    if (!canReadWorkerDetail(auth, auth, scope)) throw forbidden();

    response.json(await service.getById(id));
  });

  router.put("/:id", validateBody(workerProfileSchema), async (request, response) => {
    const auth = request.auth!;
    if (!canViewWorkerList(auth, auth)) throw forbidden();

    const id = workerId(request);
    const scope = await service.getScope(id);
    if (!scope) {
      if (canModifyWorker(auth, auth, { saleUserId: null, nvvpUserId: null })) {
        throw new HttpError(404, "Không tìm thấy hồ sơ người lao động.");
      }
      throw forbidden();
    }
    if (!canModifyWorker(auth, auth, scope)) throw forbidden();

    if (!canManageNvvpAssignment(auth) && request.body.nvvpUserId !== undefined) {
      throw forbidden();
    }

    let saleUserId: string | null | undefined = undefined;
    let nvvpUserId: string | null | undefined = undefined;

    if (auth.role === "admin") {
      if (request.body.saleUserId && request.body.nvvpUserId) {
        throw new HttpError(400, SINGLE_OWNER_ERROR_MESSAGE);
      }
      const resolvedSale = await resolveSaleUserId(request.body, service);
      const resolvedNvvp = await resolveNvvpUserId(request.body, service);
      if (resolvedSale) {
        saleUserId = resolvedSale;
        nvvpUserId = null;
      } else if (resolvedNvvp) {
        saleUserId = null;
        nvvpUserId = resolvedNvvp;
      } else {
        saleUserId = resolvedSale;
        nvvpUserId = resolvedNvvp;
      }
    } else if (auth.role === "nvvp" && canListAssignableSales(auth, auth)) {
      const resolvedSale = await resolveSaleUserId(request.body, service);
      if (resolvedSale) {
        // Assigning to a Sale transfers personal ownership away from any current NVVP owner.
        saleUserId = resolvedSale;
        nvvpUserId = null;
      } else {
        // Sending saleUserId=null or omitting it must NEVER wipe an existing nvvp_user_id.
        saleUserId = resolvedSale;
        nvvpUserId = undefined;
      }
    }

    await service.update(id, request.body, saleUserId, nvvpUserId);
    response.json({ id });
  });

  router.delete("/:id", async (request, response) => {
    const auth = request.auth!;
    if (!canDeleteWorker(auth)) throw forbidden();

    const id = workerId(request);
    const scope = await service.getScope(id);
    if (!scope) throw new HttpError(404, "Không tìm thấy hồ sơ người lao động.");

    await service.softDelete(id);
    response.json({ id });
  });

  router.get("/:id/id-cards", async (request, response) => {
    const auth = request.auth!;
    if (!canViewWorkerList(auth, auth)) throw forbidden();

    const id = workerId(request);
    const scope = await service.getScope(id);
    if (!scope) {
      if (canReadWorkerDetail(auth, auth, { saleUserId: null })) {
        throw new HttpError(404, "Không tìm thấy hồ sơ người lao động.");
      }
      throw forbidden();
    }
    if (!canReadWorkerDetail(auth, auth, scope)) throw forbidden();

    response.json(await service.getIdCardsStatus(id));
  });

  router.get("/:id/id-card/:side", async (request, response) => {
    const auth = request.auth!;
    if (!canViewWorkerList(auth, auth)) throw forbidden();

    const id = workerId(request);
    const side = parseIdCardSide(request.params.side);
    const scope = await service.getScope(id);
    if (!scope) {
      if (canReadWorkerDetail(auth, auth, { saleUserId: null })) {
        throw new HttpError(404, "Không tìm thấy hồ sơ người lao động.");
      }
      throw forbidden();
    }
    if (!canReadWorkerDetail(auth, auth, scope)) throw forbidden();

    const file = await service.getIdCardFile(id, side);
    if (!file) throw new HttpError(404, "Chưa có ảnh CCCD cho mặt này.");

    response.setHeader("Content-Type", file.mimeType);
    response.setHeader("Content-Length", String(file.buffer.length));
    response.setHeader("Cache-Control", "private, no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.status(200).end(file.buffer);
  });

  const handleUploadIdCard: RequestHandler = async (request, response) => {
    const auth = request.auth!;
    if (!canViewWorkerList(auth, auth)) throw forbidden();

    const id = workerId(request);
    const side = parseIdCardSide(request.params.side);
    const scope = await service.getScope(id);
    if (!scope) {
      if (canModifyWorker(auth, auth, { saleUserId: null })) {
        throw new HttpError(404, "Không tìm thấy hồ sơ người lao động.");
      }
      throw forbidden();
    }
    if (!canModifyWorker(auth, auth, scope)) throw forbidden();

    const { buffer, declaredMime } = await readUploadedIdCard(request);
    const validated = validateIdCardPayload(buffer, declaredMime);
    const metadata = await service.saveIdCard(id, side, {
      buffer,
      ...validated,
      uploadedBy: auth.id,
    });

    response.status(200).json({ side, ...metadata });
  };

  router.put("/:id/id-card/:side", handleUploadIdCard);
  router.post("/:id/id-card/:side", handleUploadIdCard);

  return router;
}
