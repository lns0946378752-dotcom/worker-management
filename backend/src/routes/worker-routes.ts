import { Router, type RequestHandler, type Request } from "express";

import { validateBody, validateQuery } from "../middleware/validate.js";
import {
  canCreateWorker,
  canDeleteWorker,
  canListAssignableSales,
  canModifyWorker,
  canReadWorkerDetail,
  canViewWorkerList,
  resolveWorkerListScope,
  type AccessState,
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
  getScope(id: string): Promise<WorkerRecordScope | null>;
  getById(id: string): Promise<unknown | null>;
  create(createdBy: string, input: WorkerProfileInput, saleUserId: string | null): Promise<{ id: string }>;
  /** saleUserId undefined keeps the stored value; null clears it. */
  update(id: string, input: WorkerProfileInput, saleUserId: string | null | undefined): Promise<void>;
  /** True only for an existing, approved, non-deleted account whose role is sale. */
  isAssignableSale(userId: string): Promise<boolean>;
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

/** Sale always owns their own profiles; Admin and granted NVVP may name an active Sale or leave it unchanged. */
async function resolveSaleUserId(
  auth: AccessState,
  input: WorkerProfileInput,
  service: WorkerService
): Promise<string | null | undefined> {
  if (auth.role === "sale") return auth.id;
  if (input.saleUserId === undefined) return undefined;
  if (input.saleUserId === null) return null;
  const saleUserId = input.saleUserId.toLowerCase();
  if (!(await service.isAssignableSale(saleUserId))) {
    throw new HttpError(400, "Sale phụ trách phải là tài khoản Sale đã được duyệt và đang hoạt động.");
  }
  return saleUserId;
}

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
    if (!canViewWorkerList(auth, auth)) throw forbidden();

    const { page, pageSize, search, companyId, centerName, saleUserId } = request.validatedQuery as ListQuery;
    const scope = resolveWorkerListScope(auth, auth);
    const filters: WorkerListFilters = {
      ...(search ? { search } : {}),
      ...(companyId ? { companyId: companyId.toLowerCase() } : {}),
      ...(centerName ? { centerName } : {}),
      ...(scope === null && saleUserId ? { saleUserId: saleUserId.toLowerCase() } : {}),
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

    response.json({ items: await service.listSales() });
  });

  router.post("/", validateBody(workerProfileSchema), async (request, response) => {
    const auth = request.auth!;
    if (!canCreateWorker(auth, auth)) throw forbidden();

    const saleUserId = (await resolveSaleUserId(auth, request.body, service)) ?? null;
    const created = await service.create(auth.id, request.body, saleUserId);
    response.status(201).json(created);
  });

  router.get("/:id", async (request, response) => {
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

    response.json(await service.getById(id));
  });

  router.put("/:id", validateBody(workerProfileSchema), async (request, response) => {
    const auth = request.auth!;
    if (!canViewWorkerList(auth, auth)) throw forbidden();

    const id = workerId(request);
    const scope = await service.getScope(id);
    if (!scope) {
      if (canModifyWorker(auth, auth, { saleUserId: null })) {
        throw new HttpError(404, "Không tìm thấy hồ sơ người lao động.");
      }
      throw forbidden();
    }
    if (!canModifyWorker(auth, auth, scope)) throw forbidden();

    await service.update(id, request.body, await resolveSaleUserId(auth, request.body, service));
    response.json({ id });
  });

  router.delete("/:id", async (request, response) => {
    const auth = request.auth!;
    if (!canDeleteWorker(auth, auth)) throw forbidden();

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
