import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AdminPanel } from "./AdminPanel";
import { computeAssigneePopoverStyle } from "./AssigneePicker";
import {
  applyCreatedDateModeChange,
  canFilterBySale,
  clampPageAfterLoad,
  createInitialWorkerListState,
  describeDataLoadError,
  encodeAssigneeFilter,
  formatAssigneeFilterLabel,
  formatAssigneeFilterOption,
  formatPaginationStatus,
  formatPaginationSummary,
  formatVietnamDisplayDate,
  formatWorkerAssignee,
  getVietnamTodayDateString,
  getVisibleWorkerFilters,
  hasActiveWorkerFilters,
  isLatestWorkerListRequest,
  resetWorkerFilters,
  resolveCreatedDateFilterMode,
  resolveWorkersTableStatus,
  serializeWorkerListQuery,
  shouldApplyDebouncedSearch,
  toWorkerListQuery,
  updateWorkerAssigneeFilter,
  updateWorkerFilter,
  updateWorkerPage,
  updateWorkerPageSize,
} from "./workerListState";

test("1-4. filter visibility & assignee dropdown/column by role/scope: Admin and granted NVVP (workers-all) see Sale+NVVP assignee filter and Người phụ trách; NVVP personal and Sale do not", () => {
  const sampleAssignees = [
    { id: "sale-1", fullName: "Nguyễn Sale A", email: "salea@example.test", role: "sale" as const },
    { id: "nvvp-1", fullName: "Trần NVVP B", email: "nvvpb@example.test", role: "nvvp" as const },
  ];

  // 1. Role & scope-based filter visibility matrix
  assert.deepEqual(getVisibleWorkerFilters("admin"), {
    search: true,
    companyId: true,
    saleUserId: true,
  });
  assert.deepEqual(getVisibleWorkerFilters("nvvp", true, "all"), {
    search: true,
    companyId: true,
    saleUserId: true,
  });
  assert.deepEqual(getVisibleWorkerFilters("nvvp", true, "mine"), {
    search: true,
    companyId: true,
    saleUserId: false,
  });
  assert.deepEqual(getVisibleWorkerFilters("nvvp", false, "mine"), {
    search: true,
    companyId: true,
    saleUserId: false,
  });
  assert.deepEqual(getVisibleWorkerFilters("nvvp", false, "all"), {
    search: false,
    companyId: false,
    saleUserId: false,
  });
  assert.deepEqual(getVisibleWorkerFilters("sale"), {
    search: true,
    companyId: true,
    saleUserId: false,
  });

  // 2. Admin sees 2-column SALE|NVVP assignee filter with Tất cả + Chưa phân công and unified Người phụ trách column
  assert.equal(canFilterBySale("admin"), true);
  const adminHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "workers",
      currentUserId: "admin-1",
      role: "admin",
      hasWorkerListGrant: false,
      initialAssignees: sampleAssignees,
      initialAssigneeFilterOpen: true,
      notify: () => undefined,
    })
  );
  assert.match(adminHtml, /role="combobox"[^>]*aria-label="Lọc theo người phụ trách"/);
  assert.match(adminHtml, /Tất cả người phụ trách/);
  assert.match(adminHtml, /data-assignee-filter-key=""[^>]*><span>Tất cả<\/span>/);
  assert.match(adminHtml, /data-assignee-filter-key="unassigned"[^>]*><span>Chưa phân công<\/span>/);
  assert.match(adminHtml, /role="group" aria-label="SALE"/);
  assert.match(adminHtml, /role="group" aria-label="NVVP"/);
  assert.match(adminHtml, /data-assignee-filter-key="sale:sale-1"/);
  assert.match(adminHtml, /Nguyễn Sale A/);
  assert.match(adminHtml, /salea@example\.test/);
  assert.match(adminHtml, /data-assignee-filter-key="nvvp:nvvp-1"/);
  assert.match(adminHtml, /Trần NVVP B/);
  assert.match(adminHtml, /nvvpb@example\.test/);
  assert.match(adminHtml, /<th[^>]*>Người phụ trách<\/th>/);
  assert.doesNotMatch(adminHtml, /<th>Sale phụ trách<\/th>/);
  assert.doesNotMatch(adminHtml, /Lọc theo trung tâm/);
  assert.doesNotMatch(adminHtml, /<th>Trung tâm<\/th>/);

  // 3. NVVP with grant in workers-all sees Danh sách công nhân tổng, 2-column Sale+NVVP+Chưa phân công filter, and Người phụ trách column
  assert.equal(canFilterBySale("nvvp", true, "all"), true);
  assert.equal(canFilterBySale("nvvp", true, "mine"), false);
  const nvvpAllHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "workers-all",
      currentUserId: "nvvp-1",
      role: "nvvp",
      hasWorkerListGrant: true,
      canDelete: false,
      initialAssignees: sampleAssignees,
      initialAssigneeFilterOpen: true,
      notify: () => undefined,
    })
  );
  assert.match(nvvpAllHtml, /Danh sách công nhân tổng/);
  assert.match(nvvpAllHtml, /role="combobox"[^>]*aria-label="Lọc theo người phụ trách"/);
  assert.match(nvvpAllHtml, /data-assignee-filter-key="unassigned"[^>]*><span>Chưa phân công<\/span>/);
  assert.match(nvvpAllHtml, /data-assignee-filter-key="sale:sale-1"/);
  assert.match(nvvpAllHtml, /data-assignee-filter-key="nvvp:nvvp-1"/);
  assert.match(nvvpAllHtml, /<th[^>]*>Người phụ trách<\/th>/);
  assert.doesNotMatch(nvvpAllHtml, /Lọc theo trung tâm/);
  assert.doesNotMatch(nvvpAllHtml, /<th>Trung tâm<\/th>/);

  // 3b. NVVP in personal view (workers) sees Danh sách công nhân cá nhân and NO assignee filter
  const nvvpMineHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "workers",
      currentUserId: "nvvp-1",
      role: "nvvp",
      hasWorkerListGrant: true,
      canDelete: false,
      initialAssignees: sampleAssignees,
      notify: () => undefined,
    })
  );
  assert.match(nvvpMineHtml, /Danh sách công nhân cá nhân/);
  assert.doesNotMatch(nvvpMineHtml, /Lọc theo người phụ trách/);
  assert.doesNotMatch(nvvpMineHtml, /Tất cả người phụ trách/);
  assert.doesNotMatch(nvvpMineHtml, /<th[^>]*>Người phụ trách<\/th>/);

  // 4. Sale sees heading "Danh sách cá nhân", does NOT see assignee filter/column, and never sends saleUserId/nvvpUserId in query
  assert.equal(canFilterBySale("sale"), false);
  const saleHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "workers",
      currentUserId: "sale-1",
      role: "sale",
      hasWorkerListGrant: false,
      canDelete: false,
      initialAssignees: sampleAssignees,
      notify: () => undefined,
    })
  );
  assert.match(saleHtml, /<h2>Danh sách cá nhân<\/h2>/);
  assert.doesNotMatch(saleHtml, /Lọc theo người phụ trách/);
  assert.doesNotMatch(saleHtml, /<th[^>]*>Người phụ trách<\/th>/);
  assert.doesNotMatch(saleHtml, /Lọc theo trung tâm/);
  assert.doesNotMatch(saleHtml, /<th>Trung tâm<\/th>/);
  assert.match(adminHtml, /<h2>Danh sách công nhân<\/h2>/);

  // 4b. Error state distinguishes error from empty list, hides stale pagination, and renders NO retry button
  const errorHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "workers-all",
      currentUserId: "nvvp-1",
      role: "nvvp",
      hasWorkerListGrant: true,
      canDelete: false,
      initialListError: "Máy chủ gặp lỗi khi tải danh sách công nhân (HTTP 500).",
      initialAssigneesError: "Không thể kết nối hoặc Backend không phản hồi khi tải danh sách người phụ trách.",
      initialAssigneeFilterOpen: true,
      notify: () => undefined,
    })
  );
  assert.match(errorHtml, /role="alert"[^>]*>Máy chủ gặp lỗi khi tải danh sách công nhân \(HTTP 500\)\./);
  assert.match(errorHtml, /Không thể kết nối hoặc Backend không phản hồi khi tải danh sách người phụ trách\./);
  assert.doesNotMatch(errorHtml, /Chưa có hồ sơ công nhân\./);
  assert.doesNotMatch(errorHtml, /Tổng số:/, "must not display stale pagination counts on error");
  assert.doesNotMatch(errorHtml, /Thử lại/, "must not add a Retry button");
});

test("15. query deduplication, search debounce predicate, and stale-response guard helpers behave accurately", () => {
  const q1 = toWorkerListQuery(
    { page: 1, pageSize: 10, filters: { search: "  Minh  ", companyId: "c1", saleUserId: "", nvvpUserId: "" } },
    "nvvp",
    true,
    "mine"
  );
  const q2 = toWorkerListQuery(
    { page: 1, pageSize: 10, filters: { search: "Minh", companyId: "c1", saleUserId: "ignored", nvvpUserId: "" } },
    "nvvp",
    true,
    "mine"
  );
  const q3 = toWorkerListQuery(
    { page: 1, pageSize: 10, filters: { search: "Minh", companyId: "c2", saleUserId: "", nvvpUserId: "" } },
    "nvvp",
    true,
    "mine"
  );
  assert.equal(serializeWorkerListQuery(q1), serializeWorkerListQuery(q2), "equivalent queries must produce identical key");
  assert.notEqual(serializeWorkerListQuery(q1), serializeWorkerListQuery(q3));

  assert.equal(shouldApplyDebouncedSearch("Minh", "Minh"), false);
  assert.equal(shouldApplyDebouncedSearch("  Minh  ", "Minh"), false);
  assert.equal(shouldApplyDebouncedSearch("   ", ""), false);
  assert.equal(shouldApplyDebouncedSearch("Minh", ""), true);
  assert.equal(shouldApplyDebouncedSearch("", "Minh"), true);

  assert.equal(isLatestWorkerListRequest(3, 3, false), true);
  assert.equal(isLatestWorkerListRequest(2, 3, false), false, "older response must not overwrite newer response");
  assert.equal(isLatestWorkerListRequest(3, 3, true), false, "aborted request must be ignored");
});

test("formatWorkerAssignee and formatAssigneeFilterOption display unified Sale / NVVP / Chưa phân công labels", () => {
  assert.equal(formatWorkerAssignee({ saleFullName: "Nguyễn Sale A", nvvpFullName: null }), "Sale: Nguyễn Sale A");
  assert.equal(formatWorkerAssignee({ saleFullName: null, nvvpFullName: "Trần NVVP B" }), "NVVP: Trần NVVP B");
  assert.equal(formatWorkerAssignee({ saleFullName: null, nvvpFullName: null }), "Chưa phân công");
  assert.equal(formatWorkerAssignee({}), "Chưa phân công");

  assert.equal(
    formatAssigneeFilterOption({ fullName: "Nguyễn Sale A", email: "sale@example.test", role: "sale" }),
    "Sale: Nguyễn Sale A (sale@example.test)"
  );
  assert.equal(
    formatAssigneeFilterOption({ fullName: "Trần NVVP B", email: "nvvp@example.test", role: "nvvp" }),
    "NVVP: Trần NVVP B (nvvp@example.test)"
  );
});

test("5-8. changing search, companyId, or saleUserId resets page to 1", () => {
  const onPage3 = {
    ...createInitialWorkerListState(),
    page: 3,
  };

  // 5. search resets page to 1
  const afterSearch = updateWorkerFilter(onPage3, "search", "Nguyen Van A");
  assert.equal(afterSearch.page, 1);
  assert.equal(afterSearch.filters.search, "Nguyen Van A");

  // 6. companyId resets page to 1
  const afterCompany = updateWorkerFilter({ ...afterSearch, page: 4 }, "companyId", "comp-1");
  assert.equal(afterCompany.page, 1);
  assert.equal(afterCompany.filters.companyId, "comp-1");

  // 7. assignee filter (Sale or NVVP) resets page to 1 and sets only the matching field
  const afterSale = updateWorkerAssigneeFilter({ ...afterCompany, page: 5 }, "sale:sale-1");
  assert.equal(afterSale.page, 1);
  assert.equal(afterSale.filters.saleUserId, "sale-1");
  assert.equal(afterSale.filters.nvvpUserId, "");
  assert.equal(encodeAssigneeFilter(afterSale.filters), "sale:sale-1");

  const afterNvvp = updateWorkerAssigneeFilter({ ...afterSale, page: 6 }, "nvvp:nvvp-2");
  assert.equal(afterNvvp.page, 1);
  assert.equal(afterNvvp.filters.saleUserId, "");
  assert.equal(afterNvvp.filters.nvvpUserId, "nvvp-2");
  assert.equal(encodeAssigneeFilter(afterNvvp.filters), "nvvp:nvvp-2");
  assert.equal(hasActiveWorkerFilters(afterNvvp.filters, true), true);
  assert.equal(hasActiveWorkerFilters({ search: "", companyId: "", saleUserId: "", nvvpUserId: "nvvp-2" }, false), false);

  const afterClear = updateWorkerAssigneeFilter({ ...afterNvvp, page: 2 }, "");
  assert.equal(afterClear.page, 1);
  assert.equal(afterClear.filters.saleUserId, "");
  assert.equal(afterClear.filters.nvvpUserId, "");
  assert.equal(encodeAssigneeFilter(afterClear.filters), "");
});

test("9. changing pageSize resets page to 1", () => {
  const state = {
    ...createInitialWorkerListState(),
    page: 4,
    filters: { search: "090", companyId: "comp-1", saleUserId: "sale-1", nvvpUserId: "" },
  };
  const updated = updateWorkerPageSize(state, 50);
  assert.equal(updated.page, 1);
  assert.equal(updated.pageSize, 50);
  assert.deepEqual(updated.filters, state.filters);
});

test("10. changing page preserves active filters and builds accurate Backend query for Sale and NVVP assignees", () => {
  const filteredSale = {
    page: 1,
    pageSize: 20 as const,
    filters: {
      search: "  Tran Thi B  ",
      companyId: "comp-2",
      saleUserId: "sale-2",
      nvvpUserId: "",
    },
  };
  const moved = updateWorkerPage(filteredSale, 3, 5);
  assert.equal(moved.page, 3);
  assert.equal(moved.pageSize, 20);
  assert.deepEqual(moved.filters, filteredSale.filters);

  assert.deepEqual(toWorkerListQuery(moved, "admin"), {
    page: 3,
    pageSize: 20,
    search: "Tran Thi B",
    companyId: "comp-2",
    saleUserId: "sale-2",
  });

  // Selecting an NVVP assignee sends nvvpUserId in global list query
  const filteredNvvp = updateWorkerPage(
    {
      ...moved,
      filters: { search: "Tran Thi B", companyId: "comp-2", saleUserId: "", nvvpUserId: "nvvp-3" },
    },
    2,
    5
  );
  assert.deepEqual(toWorkerListQuery(filteredNvvp, "admin"), {
    page: 2,
    pageSize: 20,
    search: "Tran Thi B",
    companyId: "comp-2",
    nvvpUserId: "nvvp-3",
  });
  assert.deepEqual(toWorkerListQuery(filteredNvvp, "nvvp", true, "all"), {
    page: 2,
    pageSize: 20,
    scope: "all",
    search: "Tran Thi B",
    companyId: "comp-2",
    nvvpUserId: "nvvp-3",
  });

  // For Sale role, neither saleUserId nor nvvpUserId is included in the query
  assert.deepEqual(toWorkerListQuery(moved, "sale"), {
    page: 3,
    pageSize: 20,
    search: "Tran Thi B",
    companyId: "comp-2",
  });
  assert.deepEqual(toWorkerListQuery(filteredNvvp, "sale"), {
    page: 2,
    pageSize: 20,
    search: "Tran Thi B",
    companyId: "comp-2",
  });

  // For NVVP personal view (mine), scope="mine" is sent and both saleUserId & nvvpUserId are stripped even if granted
  assert.deepEqual(toWorkerListQuery(moved, "nvvp", true, "mine"), {
    page: 3,
    pageSize: 20,
    scope: "mine",
    search: "Tran Thi B",
    companyId: "comp-2",
  });
  assert.deepEqual(toWorkerListQuery(filteredNvvp, "nvvp", true, "mine"), {
    page: 2,
    pageSize: 20,
    scope: "mine",
    search: "Tran Thi B",
    companyId: "comp-2",
  });

  // For granted NVVP global view (all), scope="all" and saleUserId are both sent
  assert.deepEqual(toWorkerListQuery(moved, "nvvp", true, "all"), {
    page: 3,
    pageSize: 20,
    scope: "all",
    search: "Tran Thi B",
    companyId: "comp-2",
    saleUserId: "sale-2",
  });
});

test("11. resetting filters clears all filter fields including saleUserId and nvvpUserId and resets page to 1", () => {
  const dirty = {
    page: 4,
    pageSize: 20 as const,
    filters: {
      search: "Hoa",
      companyId: "comp-1",
      saleUserId: "sale-1",
      nvvpUserId: "nvvp-1",
    },
  };
  const cleared = resetWorkerFilters(dirty);
  assert.equal(cleared.page, 1);
  assert.equal(cleared.pageSize, 20);
  assert.deepEqual(cleared.filters, {
    search: "",
    companyId: "",
    saleUserId: "",
    nvvpUserId: "",
    unassigned: false,
    createdDate: "",
  });
});

test("16. unassigned filter state, label formatting, query serialization, pagination status, and safe error classification", () => {
  const sampleAssignees = [
    { id: "sale-1", fullName: "Nguyễn Sale A", email: "salea@example.test", role: "sale" as const },
    { id: "nvvp-1", fullName: "Trần NVVP B", email: "nvvpb@example.test", role: "nvvp" as const },
  ];

  // Unassigned filter selection sets unassigned=true, clears saleUserId/nvvpUserId, resets page=1
  const unassignedState = updateWorkerAssigneeFilter(
    {
      page: 3,
      pageSize: 10,
      filters: { search: "", companyId: "", saleUserId: "sale-1", nvvpUserId: "", unassigned: false },
    },
    "unassigned"
  );
  assert.equal(unassignedState.page, 1);
  assert.equal(unassignedState.filters.unassigned, true);
  assert.equal(unassignedState.filters.saleUserId, "");
  assert.equal(unassignedState.filters.nvvpUserId, "");
  assert.equal(encodeAssigneeFilter(unassignedState.filters), "unassigned");
  assert.equal(hasActiveWorkerFilters(unassignedState.filters, true), true);
  assert.equal(hasActiveWorkerFilters(unassignedState.filters, false), false);

  assert.equal(formatAssigneeFilterLabel("", sampleAssignees), "Tất cả người phụ trách");
  assert.equal(formatAssigneeFilterLabel("unassigned", sampleAssignees), "Chưa phân công");
  assert.equal(formatAssigneeFilterLabel("sale:sale-1", sampleAssignees), "SALE · Nguyễn Sale A (salea@example.test)");
  assert.equal(formatAssigneeFilterLabel("nvvp:nvvp-1", sampleAssignees), "NVVP · Trần NVVP B (nvvpb@example.test)");

  // Query includes unassigned=true ONLY for Admin & granted NVVP global view, stripped for Sale & NVVP personal view
  assert.deepEqual(toWorkerListQuery(unassignedState, "admin"), { page: 1, pageSize: 10, unassigned: true });
  assert.deepEqual(toWorkerListQuery(unassignedState, "nvvp", true, "all"), {
    page: 1,
    pageSize: 10,
    scope: "all",
    unassigned: true,
  });
  assert.deepEqual(toWorkerListQuery(unassignedState, "nvvp", true, "mine"), {
    page: 1,
    pageSize: 10,
    scope: "mine",
  });
  assert.deepEqual(toWorkerListQuery(unassignedState, "sale"), { page: 1, pageSize: 10 });

  // Pagination status hides stale numbers during loading and error
  const stalePagination = { page: 2, pageSize: 10, totalItems: 42, totalPages: 5 };
  assert.equal(formatPaginationStatus({ loading: true, error: null, pagination: stalePagination }), "Đang tải...");
  assert.equal(
    formatPaginationStatus({ loading: false, error: "Máy chủ gặp lỗi (HTTP 500).", pagination: stalePagination }),
    ""
  );
  assert.equal(
    formatPaginationStatus({ loading: false, error: null, pagination: stalePagination }),
    "Tổng số: 42 hồ sơ · Trang 2/5"
  );

  // resolveWorkersTableStatus separates loading, error, empty, and rows
  assert.deepEqual(
    resolveWorkersTableStatus({ loading: false, error: "Lỗi tải", itemsCount: 0, hasActiveFilters: false }),
    { kind: "error", message: "Lỗi tải" }
  );

  // describeDataLoadError maps HTTP 400, 401, 403, 5xx, offline, timeout, network, unknown without leaking SQL/stack/token
  const sensitivePayload = {
    response: {
      status: 500,
      data: { message: "SELECT * FROM dbo.users; Bearer eyJhbGciOi; at Object.<anonymous> (app.ts:1)" },
    },
  };
  const msg500 = describeDataLoadError(sensitivePayload, "danh sách công nhân");
  assert.match(msg500, /HTTP 500/);
  assert.doesNotMatch(msg500, /SELECT|Bearer|app\.ts/);

  assert.match(describeDataLoadError({ response: { status: 400 } }, "danh sách công nhân"), /HTTP 400/);
  assert.match(describeDataLoadError({ response: { status: 401 } }, "danh sách công nhân"), /HTTP 401/);
  assert.match(describeDataLoadError({ response: { status: 403 } }, "danh sách người phụ trách"), /HTTP 403/);
  assert.match(describeDataLoadError({ response: { status: 503 } }, "danh sách công nhân"), /HTTP 503/);
  assert.match(
    describeDataLoadError({ code: "ERR_NETWORK" }, "danh sách công nhân", { isOnline: false }),
    /Mất kết nối mạng/
  );
  assert.match(
    describeDataLoadError({ code: "ECONNABORTED" }, "danh sách công nhân", { isOnline: true }),
    /Backend không phản hồi/
  );
  assert.match(
    describeDataLoadError({ code: "ERR_NETWORK" }, "danh sách người phụ trách", { isOnline: true }),
    /Backend không phản hồi/
  );
  assert.match(
    describeDataLoadError(new Error("raw internal error"), "danh sách công nhân", { isOnline: true }),
    /lỗi không xác định/
  );
});

test("17. Dashboard OverviewPage renders loading, clickable 5-card KPI navigation, and explicit error state without conflating with empty", () => {
  const loadingHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "dashboard",
      currentUserId: "admin-1",
      role: "admin",
      notify: () => undefined,
    })
  );
  assert.match(loadingHtml, /role="status"[^>]*>Đang tải số liệu\.\.\./);
  assert.match(loadingHtml, /disabled="">Đang tải\.\.\.<\/button>/);

  const successHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "dashboard",
      currentUserId: "admin-1",
      role: "admin",
      initialOverview: {
        workers: { total: 8, newToday: 5, todayDate: "2026-11-30" },
        accounts: { pending: 2, active: 9 },
        companies: 3,
      },
      onNavigate: () => undefined,
      notify: () => undefined,
    })
  );
  assert.match(successHtml, /<button type="button" data-dashboard-target="workers" class="dashboard-card dashboard-card-highlight dashboard-card-wide"><span>Tổng công nhân<\/span><strong>8<\/strong><\/button>/);
  assert.match(successHtml, /<button type="button" data-dashboard-target="workers" data-dashboard-created-date="2026-11-30" class="dashboard-card dashboard-card-wide"><span>Công nhân mới hôm nay<\/span><strong>5<\/strong><\/button>/);
  assert.doesNotMatch(successHtml, /Công nhân mới \(30 ngày\)/);
  assert.match(successHtml, /<button type="button" data-dashboard-target="accounts" class="dashboard-card"><span>Tài khoản chờ duyệt<\/span><strong>2<\/strong><\/button>/);
  assert.match(successHtml, /<button type="button" data-dashboard-target="accounts" class="dashboard-card"><span>Tài khoản đang hoạt động<\/span><strong>9<\/strong><\/button>/);
  assert.match(successHtml, /<button type="button" data-dashboard-target="companies" class="dashboard-card"><span>Công ty<\/span><strong>3<\/strong><\/button>/);

  const errorHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "dashboard",
      currentUserId: "admin-1",
      role: "admin",
      initialOverviewError: "Máy chủ gặp lỗi khi tải số liệu tổng quan (HTTP 500).",
      notify: () => undefined,
    })
  );
  assert.match(errorHtml, /empty-state-error" role="alert">Máy chủ gặp lỗi khi tải số liệu tổng quan \(HTTP 500\)\.</);
  assert.doesNotMatch(errorHtml, /Chưa có số liệu tổng quan\./);
  assert.doesNotMatch(errorHtml, /dashboard-card/);
});

test("12. formatPaginationSummary displays totalItems, current page, and totalPages accurately", () => {
  assert.equal(
    formatPaginationSummary({ page: 2, pageSize: 10, totalItems: 125, totalPages: 13 }),
    "Tổng số: 125 hồ sơ · Trang 2/13"
  );
  assert.equal(
    formatPaginationSummary({ page: 1, pageSize: 10, totalItems: 0, totalPages: 1 }),
    "Tổng số: 0 hồ sơ · Trang 1/1"
  );
  assert.equal(formatPaginationSummary(null), "Tổng số: 0 hồ sơ · Trang 1/1");
});

test("13. clampPageAfterLoad steps back to a valid page when deleting the last item on a page", () => {
  assert.equal(clampPageAfterLoad(3, 2), 2);
  assert.equal(clampPageAfterLoad(2, 1), 1);
  assert.equal(clampPageAfterLoad(2, 0), 1);
  assert.equal(clampPageAfterLoad(2, 2), 2);
});

test("14. resolveWorkersTableStatus reports loading, empty, filtered-empty, and rows states", () => {
  assert.deepEqual(resolveWorkersTableStatus({ loading: true, itemsCount: 0, hasActiveFilters: false }), {
    kind: "loading",
    message: "Đang tải danh sách công nhân...",
  });
  assert.deepEqual(resolveWorkersTableStatus({ loading: false, itemsCount: 0, hasActiveFilters: false }), {
    kind: "empty",
    message: "Chưa có hồ sơ công nhân.",
  });
  assert.deepEqual(resolveWorkersTableStatus({ loading: false, itemsCount: 0, hasActiveFilters: true }), {
    kind: "empty",
    message: "Không tìm thấy hồ sơ công nhân phù hợp với bộ lọc.",
  });
  assert.deepEqual(resolveWorkersTableStatus({ loading: false, itemsCount: 5, hasActiveFilters: true }), {
    kind: "rows",
    message: "",
  });
});

test("18. computeAssigneePopoverStyle keeps dropdown popovers clamped within viewport on desktop, tablet, and mobile", () => {
  // Desktop 1440px left-aligned AssigneePicker: fits without shifting
  assert.deepEqual(computeAssigneePopoverStyle({ left: 690, right: 1000 }, 1440, "left"), {
    left: "0px",
    right: "auto",
    width: "560px",
  });

  // Laptop 1024px left-aligned AssigneePicker in col 2: shifts left to stay 16px inside right edge
  const laptop = computeAssigneePopoverStyle({ left: 646, right: 984 }, 1024, "left");
  assert.equal(laptop.width, "560px");
  assert.equal(laptop.left, "-198px"); // 646 - 198 = 448; 448 + 560 = 1008 <= 1024 - 16

  // Tablet 768px left-aligned AssigneePicker in col 2: shifts left to stay 16px inside right edge
  const tablet = computeAssigneePopoverStyle({ left: 384, right: 724 }, 768, "left");
  assert.equal(tablet.width, "560px");
  assert.equal(tablet.left, "-192px"); // 384 - 192 = 192; 192 + 560 = 752 <= 768 - 16

  // Mobile 390px right-aligned AssigneeFilterDropdown: clamps to 16px left & right margins (never overflows left)
  const mobileFilter = computeAssigneePopoverStyle({ left: 29, right: 235 }, 390, "right");
  assert.equal(mobileFilter.width, "358px");
  assert.equal(mobileFilter.left, "-13px"); // 29 - 13 = 16; 16 + 358 = 374 = 390 - 16

  // Mobile 390px left-aligned AssigneePicker: clamps to 16px left & right margins
  const mobileForm = computeAssigneePopoverStyle({ left: 35, right: 355 }, 390, "left");
  assert.equal(mobileForm.width, "358px");
  assert.equal(mobileForm.left, "-19px"); // 35 - 19 = 16; 16 + 358 = 374 = 390 - 16
});

test("19. createdDate filter supports all/today/custom modes on personal & global lists, combines with filters & pagination, clears cleanly, and never adds Ngày tạo column", () => {
  assert.equal(getVietnamTodayDateString(new Date("2026-11-29T16:59:59.999Z")), "2026-11-29");
  assert.equal(getVietnamTodayDateString(new Date("2026-11-29T17:00:00.000Z")), "2026-11-30");
  assert.equal(formatVietnamDisplayDate("2026-11-30"), "30/11/2026");

  // Mode resolution: all / today / custom
  assert.equal(resolveCreatedDateFilterMode("", "2026-11-30"), "all");
  assert.equal(resolveCreatedDateFilterMode("2026-11-30", "2026-11-30"), "today");
  assert.equal(resolveCreatedDateFilterMode("2026-11-15", "2026-11-30"), "custom");

  // Initial state from Dashboard KPI "Công nhân mới hôm nay" sets ONLY createdDate (no assignee filter)
  const fromKpi = createInitialWorkerListState({ createdDate: "2026-11-30" });
  assert.equal(hasActiveWorkerFilters(fromKpi.filters, true), true);
  assert.deepEqual(toWorkerListQuery(fromKpi, "admin"), {
    page: 1,
    pageSize: 10,
    createdDate: "2026-11-30",
  });

  // Combining createdDate with search, companyId, assignee, and pagination keeps createdDate intact
  const combined = updateWorkerAssigneeFilter(
    updateWorkerFilter(
      updateWorkerFilter({ ...fromKpi, page: 3 }, "search", "Minh"),
      "companyId",
      "comp-1"
    ),
    "sale:sale-1"
  );
  assert.equal(combined.page, 1);
  const page2Combined = updateWorkerPage(combined, 2, 5);
  assert.deepEqual(toWorkerListQuery(page2Combined, "admin"), {
    page: 2,
    pageSize: 10,
    search: "Minh",
    companyId: "comp-1",
    saleUserId: "sale-1",
    createdDate: "2026-11-30",
  });
  // Personal scopes (Sale and NVVP mine) keep createdDate while stripping assignee params
  assert.deepEqual(toWorkerListQuery(page2Combined, "sale"), {
    page: 2,
    pageSize: 10,
    search: "Minh",
    companyId: "comp-1",
    createdDate: "2026-11-30",
  });
  assert.deepEqual(toWorkerListQuery(page2Combined, "nvvp", true, "mine"), {
    page: 2,
    pageSize: 10,
    scope: "mine",
    search: "Minh",
    companyId: "comp-1",
    createdDate: "2026-11-30",
  });

  // applyCreatedDateModeChange: switching to "all" clears ONLY createdDate while preserving search/company/assignee & resetting page=1
  const clearedDateOnly = applyCreatedDateModeChange(page2Combined, "all", "2026-11-30");
  assert.equal(clearedDateOnly.page, 1);
  assert.deepEqual(toWorkerListQuery(clearedDateOnly, "admin"), {
    page: 1,
    pageSize: 10,
    search: "Minh",
    companyId: "comp-1",
    saleUserId: "sale-1",
  });

  // Switching to "today" applies today's UTC+7 date and resets page=1
  const switchedToday = applyCreatedDateModeChange(updateWorkerPage(clearedDateOnly, 3, 5), "today", "2026-11-30");
  assert.equal(switchedToday.page, 1);
  assert.equal(switchedToday.filters.createdDate, "2026-11-30");

  assert.notEqual(
    serializeWorkerListQuery(toWorkerListQuery(combined, "admin")),
    serializeWorkerListQuery(toWorkerListQuery(clearedDateOnly, "admin"))
  );

  // Clearing via resetWorkerFilters removes createdDate and all other filters
  const cleared = resetWorkerFilters(combined);
  assert.equal(hasActiveWorkerFilters(cleared.filters, true), false);
  assert.deepEqual(toWorkerListQuery(cleared, "admin"), { page: 1, pageSize: 10 });

  // SSR render: Sale personal list & NVVP personal list BOTH include Lọc theo ngày tạo (Tất cả ngày / Hôm nay / Chọn ngày) and NO Ngày tạo column
  const saleListHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "workers",
      currentUserId: "sale-1",
      role: "sale",
      canDelete: false,
      notify: () => undefined,
    })
  );
  assert.match(saleListHtml, /aria-label="Lọc theo ngày tạo"/);
  assert.match(saleListHtml, /<option value="all" selected="">Tất cả ngày<\/option>/);
  assert.match(saleListHtml, /<option value="today">Hôm nay<\/option>/);
  assert.match(saleListHtml, /<option value="custom">Chọn ngày<\/option>/);
  assert.doesNotMatch(saleListHtml, /aria-label="Chọn ngày tạo hồ sơ"/);
  assert.doesNotMatch(saleListHtml, /<th[^>]*>Ngày tạo<\/th>/);

  // SSR render: custom date opens native date picker with chosen date & shows active banner
  const customDateHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "workers",
      currentUserId: "admin-1",
      role: "admin",
      initialCreatedDate: "2026-11-15",
      notify: () => undefined,
    })
  );
  assert.match(customDateHtml, /<option value="custom" selected="">Chọn ngày<\/option>/);
  assert.match(customDateHtml, /type="date"[^>]*aria-label="Chọn ngày tạo hồ sơ"[^>]*value="2026-11-15"/);
  assert.match(customDateHtml, /data-active-created-date="2026-11-15"/);
  assert.match(customDateHtml, /Đang lọc hồ sơ tạo ngày <strong>15\/11\/2026<\/strong> \(UTC\+7\)/);
  assert.match(customDateHtml, /Xóa lọc ngày tạo/);
  assert.doesNotMatch(customDateHtml, /<th[^>]*>Ngày tạo<\/th>/);
  assert.match(customDateHtml, /<button type="button" class="button button-quiet">Xóa bộ lọc<\/button>/);

  // SSR render: today date (from KPI Dashboard) selects "Hôm nay" and shows (Hôm nay · UTC+7)
  const todayVn = getVietnamTodayDateString();
  const todayHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "workers",
      currentUserId: "admin-1",
      role: "admin",
      initialCreatedDate: todayVn,
      notify: () => undefined,
    })
  );
  assert.match(todayHtml, /<option value="today" selected="">Hôm nay<\/option>/);
  assert.match(todayHtml, /\(Hôm nay · UTC\+7\)/);
  assert.doesNotMatch(todayHtml, /aria-label="Chọn ngày tạo hồ sơ"/);
});

