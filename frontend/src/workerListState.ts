import type { AssigneeOption, PageResult, Role, WorkerListQuery } from "./api";

export const PAGE_SIZE_OPTIONS = [10, 20, 50] as const;
export type WorkerPageSize = (typeof PAGE_SIZE_OPTIONS)[number];
export type WorkerListScopeMode = "mine" | "all";

export type WorkerFilterValues = {
  search: string;
  companyId: string;
  saleUserId: string;
  nvvpUserId: string;
  unassigned?: boolean;
  createdDate?: string;
};

export type WorkerListViewState = {
  page: number;
  pageSize: WorkerPageSize;
  filters: WorkerFilterValues;
};

export const emptyWorkerFilters: WorkerFilterValues = {
  search: "",
  companyId: "",
  saleUserId: "",
  nvvpUserId: "",
  unassigned: false,
  createdDate: "",
};

export type CreatedDateFilterMode = "all" | "today" | "custom";

const VIETNAM_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;

export function getVietnamTodayDateString(now: Date = new Date()): string {
  return new Date(now.getTime() + VIETNAM_UTC_OFFSET_MS).toISOString().slice(0, 10);
}

export function formatVietnamDisplayDate(isoDate: string): string {
  const trimmed = isoDate.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return trimmed;
  return `${match[3]}/${match[2]}/${match[1]}`;
}

export function resolveCreatedDateFilterMode(
  createdDate: string | undefined,
  todayDate: string = getVietnamTodayDateString()
): CreatedDateFilterMode {
  const trimmed = createdDate?.trim() ?? "";
  if (!trimmed) return "all";
  if (trimmed === todayDate) return "today";
  return "custom";
}

export function applyCreatedDateModeChange(
  state: WorkerListViewState,
  mode: CreatedDateFilterMode,
  todayDate: string = getVietnamTodayDateString()
): WorkerListViewState {
  if (mode === "all") return updateWorkerFilter(state, "createdDate", "");
  if (mode === "today") return updateWorkerFilter(state, "createdDate", todayDate);
  return state;
}

export function createInitialWorkerListState(
  initialFilters?: Partial<WorkerFilterValues>
): WorkerListViewState {
  return {
    page: 1,
    pageSize: 10,
    filters: {
      ...emptyWorkerFilters,
      ...initialFilters,
    },
  };
}

/**
 * Only Admin and NVVP with worker_list_grant in global view ("all") may see and use the Sale filter.
 * Sale accounts and NVVP personal view ("mine") are scoped to their own profiles and never see or use the Sale filter.
 */
export function canFilterBySale(
  role: Role,
  hasWorkerListGrant = false,
  scopeMode: WorkerListScopeMode = "all"
): boolean {
  if (role === "admin") return true;
  if (role === "nvvp") return hasWorkerListGrant === true && scopeMode === "all";
  return false;
}

export function getVisibleWorkerFilters(
  role: Role,
  hasWorkerListGrant = false,
  scopeMode: WorkerListScopeMode = "all"
) {
  const canViewList =
    role === "admin" ||
    role === "sale" ||
    (role === "nvvp" && (scopeMode === "mine" || hasWorkerListGrant === true));
  return {
    search: canViewList,
    companyId: canViewList,
    saleUserId: canFilterBySale(role, hasWorkerListGrant, scopeMode),
  };
}

export function hasActiveWorkerFilters(filters: WorkerFilterValues, showSaleFilter = true): boolean {
  return Boolean(
    filters.search.trim() ||
      filters.companyId.trim() ||
      filters.createdDate?.trim() ||
      (showSaleFilter && (filters.saleUserId.trim() || filters.nvvpUserId.trim() || filters.unassigned === true))
  );
}

export function encodeAssigneeFilter(
  filters: Pick<WorkerFilterValues, "saleUserId" | "nvvpUserId" | "unassigned">
): string {
  if (filters.unassigned === true) return "unassigned";
  const saleId = filters.saleUserId.trim();
  if (saleId) return `sale:${saleId}`;
  const nvvpId = filters.nvvpUserId.trim();
  if (nvvpId) return `nvvp:${nvvpId}`;
  return "";
}

export function updateWorkerAssigneeFilter(
  state: WorkerListViewState,
  encodedValue: string
): WorkerListViewState {
  const trimmed = encodedValue.trim();
  let saleUserId = "";
  let nvvpUserId = "";
  let unassigned = false;
  if (trimmed === "unassigned") {
    unassigned = true;
  } else if (trimmed.startsWith("sale:")) {
    saleUserId = trimmed.slice("sale:".length).trim();
  } else if (trimmed.startsWith("nvvp:")) {
    nvvpUserId = trimmed.slice("nvvp:".length).trim();
  }
  return {
    ...state,
    page: 1,
    filters: {
      ...state.filters,
      saleUserId,
      nvvpUserId,
      unassigned,
    },
  };
}

export function formatAssigneeFilterLabel(encodedValue: string, assignees: AssigneeOption[]): string {
  const trimmed = encodedValue.trim();
  if (!trimmed) return "Tất cả người phụ trách";
  if (trimmed === "unassigned") return "Chưa phân công";
  if (trimmed.startsWith("sale:")) {
    const id = trimmed.slice("sale:".length).trim().toLowerCase();
    const match = assignees.find((item) => item.role === "sale" && item.id.toLowerCase() === id);
    if (match) return match.email ? `SALE · ${match.fullName} (${match.email})` : `SALE · ${match.fullName}`;
    return `SALE · ${id}`;
  }
  if (trimmed.startsWith("nvvp:")) {
    const id = trimmed.slice("nvvp:".length).trim().toLowerCase();
    const match = assignees.find((item) => item.role === "nvvp" && item.id.toLowerCase() === id);
    if (match) return match.email ? `NVVP · ${match.fullName} (${match.email})` : `NVVP · ${match.fullName}`;
    return `NVVP · ${id}`;
  }
  return "Tất cả người phụ trách";
}

export function formatAssigneeFilterOption(option: {
  fullName: string;
  email: string;
  role: "sale" | "nvvp";
}): string {
  const prefix = option.role === "sale" ? "Sale" : "NVVP";
  return `${prefix}: ${option.fullName} (${option.email})`;
}

export function updateWorkerFilter<K extends keyof WorkerFilterValues>(
  state: WorkerListViewState,
  key: K,
  value: WorkerFilterValues[K]
): WorkerListViewState {
  return {
    ...state,
    page: 1,
    filters: {
      ...state.filters,
      [key]: value,
    },
  };
}

export function updateWorkerPageSize(state: WorkerListViewState, pageSize: WorkerPageSize): WorkerListViewState {
  return {
    ...state,
    page: 1,
    pageSize,
  };
}

export function updateWorkerPage(state: WorkerListViewState, nextPage: number, totalPages: number): WorkerListViewState {
  const safeTotalPages = Math.max(1, totalPages);
  const clamped = Math.min(Math.max(1, Math.trunc(nextPage)), safeTotalPages);
  return {
    ...state,
    page: clamped,
  };
}

export function resetWorkerFilters(state: WorkerListViewState): WorkerListViewState {
  return {
    ...state,
    page: 1,
    filters: { ...emptyWorkerFilters },
  };
}

export function clampPageAfterLoad(currentPage: number, totalPages: number): number {
  const safeTotalPages = Math.max(1, totalPages);
  if (currentPage > safeTotalPages) return safeTotalPages;
  if (currentPage < 1) return 1;
  return currentPage;
}

export function toWorkerListQuery(
  state: WorkerListViewState,
  role: Role,
  hasWorkerListGrant = false,
  scopeMode: WorkerListScopeMode = "all"
): WorkerListQuery {
  const query: WorkerListQuery = {
    page: state.page,
    pageSize: state.pageSize,
  };
  if (role === "nvvp") {
    query.scope = scopeMode;
  }
  const search = state.filters.search.trim();
  const companyId = state.filters.companyId.trim();
  const saleUserId = state.filters.saleUserId.trim();
  const nvvpUserId = state.filters.nvvpUserId.trim();
  const createdDate = state.filters.createdDate?.trim() ?? "";

  if (search) query.search = search;
  if (companyId) query.companyId = companyId;
  if (createdDate) query.createdDate = createdDate;
  if (canFilterBySale(role, hasWorkerListGrant, scopeMode)) {
    if (state.filters.unassigned === true) {
      query.unassigned = true;
    } else {
      if (saleUserId) query.saleUserId = saleUserId;
      if (nvvpUserId) query.nvvpUserId = nvvpUserId;
    }
  }

  return query;
}

export function serializeWorkerListQuery(query: WorkerListQuery): string {
  return JSON.stringify({
    page: query.page,
    pageSize: query.pageSize,
    scope: query.scope ?? null,
    search: query.search ?? "",
    companyId: query.companyId ?? "",
    centerName: query.centerName ?? "",
    saleUserId: query.saleUserId ?? "",
    nvvpUserId: query.nvvpUserId ?? "",
    unassigned: query.unassigned === true,
    createdDate: query.createdDate ?? "",
  });
}

export function shouldApplyDebouncedSearch(searchInput: string, appliedSearch: string): boolean {
  return searchInput.trim() !== appliedSearch.trim();
}

export function isLatestWorkerListRequest(
  requestId: number,
  latestRequestId: number,
  aborted: boolean
): boolean {
  return !aborted && requestId === latestRequestId;
}

export function formatWorkerAssignee(worker: {
  saleFullName?: string | null;
  nvvpFullName?: string | null;
}): string {
  if (worker.saleFullName?.trim()) return `Sale: ${worker.saleFullName.trim()}`;
  if (worker.nvvpFullName?.trim()) return `NVVP: ${worker.nvvpFullName.trim()}`;
  return "Chưa phân công";
}

export function formatPaginationSummary(
  pagination: PageResult<unknown>["pagination"] | null | undefined
): string {
  const totalItems = pagination?.totalItems ?? 0;
  const page = pagination?.page ?? 1;
  const totalPages = Math.max(1, pagination?.totalPages ?? 1);
  return `Tổng số: ${totalItems} hồ sơ · Trang ${page}/${totalPages}`;
}

export function formatPaginationStatus(input: {
  loading: boolean;
  error?: string | null;
  pagination: PageResult<unknown>["pagination"] | null | undefined;
}): string {
  if (input.loading) return "Đang tải...";
  if (input.error) return "";
  return formatPaginationSummary(input.pagination);
}

/**
 * Classifies data-loading failures for GET /api/workers and GET /api/workers/assignees
 * into safe, deterministic Vietnamese causes without leaking SQL, stack traces, or tokens.
 */
export function describeDataLoadError(
  error: unknown,
  resourceLabel: string,
  options?: { isOnline?: boolean }
): string {
  const errObj = typeof error === "object" && error !== null ? (error as Record<string, unknown>) : null;
  const response =
    errObj && typeof errObj.response === "object" && errObj.response !== null
      ? (errObj.response as { status?: unknown })
      : null;
  const status = typeof response?.status === "number" && Number.isFinite(response.status) ? response.status : null;

  if (status !== null) {
    if (status === 400) return `Yêu cầu tải ${resourceLabel} không hợp lệ (HTTP 400).`;
    if (status === 401) return `Phiên đăng nhập không hợp lệ hoặc đã hết hạn khi tải ${resourceLabel} (HTTP 401).`;
    if (status === 403) return `Bạn không có quyền truy cập ${resourceLabel} (HTTP 403).`;
    if (status === 429) return `Gửi quá nhiều yêu cầu khi tải ${resourceLabel} (HTTP 429).`;
    if (status >= 500 && status < 600) return `Máy chủ gặp lỗi khi tải ${resourceLabel} (HTTP ${status}).`;
    return `Không thể tải ${resourceLabel} (HTTP ${status}).`;
  }

  const isOnline = options?.isOnline ?? (typeof navigator !== "undefined" ? navigator.onLine : true);
  if (isOnline === false) {
    return `Mất kết nối mạng, không thể tải ${resourceLabel}.`;
  }

  const code = typeof errObj?.code === "string" ? errObj.code : "";
  if (code === "ECONNABORTED" || code === "ETIMEDOUT") {
    return `Backend không phản hồi (hết thời gian chờ) khi tải ${resourceLabel}.`;
  }
  if (code === "ERR_NETWORK" || (errObj && "request" in errObj && !response)) {
    return `Không thể kết nối hoặc Backend không phản hồi khi tải ${resourceLabel}.`;
  }

  return `Không thể tải ${resourceLabel} do lỗi không xác định.`;
}

export function resolveWorkersTableStatus(input: {
  loading: boolean;
  error?: string | null;
  itemsCount: number;
  hasActiveFilters: boolean;
}): { kind: "loading" | "error" | "empty" | "rows"; message: string } {
  if (input.loading) {
    return { kind: "loading", message: "Đang tải danh sách công nhân..." };
  }
  if (input.error) {
    return { kind: "error", message: input.error };
  }
  if (input.itemsCount === 0) {
    return {
      kind: "empty",
      message: input.hasActiveFilters
        ? "Không tìm thấy hồ sơ công nhân phù hợp với bộ lọc."
        : "Chưa có hồ sơ công nhân.",
    };
  }
  return { kind: "rows", message: "" };
}

