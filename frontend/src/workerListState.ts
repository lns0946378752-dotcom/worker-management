import type { PageResult, Role, WorkerListQuery } from "./api";

export const PAGE_SIZE_OPTIONS = [10, 20, 50] as const;
export type WorkerPageSize = (typeof PAGE_SIZE_OPTIONS)[number];

export type WorkerFilterValues = {
  search: string;
  companyId: string;
  centerName: string;
  saleUserId: string;
};

export type WorkerListViewState = {
  page: number;
  pageSize: WorkerPageSize;
  filters: WorkerFilterValues;
};

export const emptyWorkerFilters: WorkerFilterValues = {
  search: "",
  companyId: "",
  centerName: "",
  saleUserId: "",
};

export function createInitialWorkerListState(): WorkerListViewState {
  return {
    page: 1,
    pageSize: 10,
    filters: { ...emptyWorkerFilters },
  };
}

/**
 * Only Admin and NVVP with worker_list_grant may see and use the Sale filter.
 * Sale accounts are scoped to their own profiles and never see or use the Sale filter.
 */
export function canFilterBySale(role: Role, hasWorkerListGrant = false): boolean {
  if (role === "admin") return true;
  if (role === "nvvp") return hasWorkerListGrant === true;
  return false;
}

export function getVisibleWorkerFilters(role: Role, hasWorkerListGrant = false) {
  const canViewList = role === "admin" || role === "sale" || (role === "nvvp" && hasWorkerListGrant === true);
  return {
    search: canViewList,
    companyId: canViewList,
    centerName: canViewList,
    saleUserId: canFilterBySale(role, hasWorkerListGrant),
  };
}

export function hasActiveWorkerFilters(filters: WorkerFilterValues, showSaleFilter = true): boolean {
  return Boolean(
    filters.search.trim() ||
      filters.companyId.trim() ||
      filters.centerName.trim() ||
      (showSaleFilter && filters.saleUserId.trim())
  );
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
  hasWorkerListGrant = false
): WorkerListQuery {
  const query: WorkerListQuery = {
    page: state.page,
    pageSize: state.pageSize,
  };
  const search = state.filters.search.trim();
  const companyId = state.filters.companyId.trim();
  const centerName = state.filters.centerName.trim();
  const saleUserId = state.filters.saleUserId.trim();

  if (search) query.search = search;
  if (companyId) query.companyId = companyId;
  if (centerName) query.centerName = centerName;
  if (canFilterBySale(role, hasWorkerListGrant) && saleUserId) {
    query.saleUserId = saleUserId;
  }

  return query;
}

export function formatPaginationSummary(
  pagination: PageResult<unknown>["pagination"] | null | undefined
): string {
  const totalItems = pagination?.totalItems ?? 0;
  const page = pagination?.page ?? 1;
  const totalPages = Math.max(1, pagination?.totalPages ?? 1);
  return `Tổng số: ${totalItems} hồ sơ · Trang ${page}/${totalPages}`;
}

export function resolveWorkersTableStatus(input: {
  loading: boolean;
  itemsCount: number;
  hasActiveFilters: boolean;
}): { kind: "loading" | "empty" | "rows"; message: string } {
  if (input.loading) {
    return { kind: "loading", message: "Đang tải danh sách công nhân..." };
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

