import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { AdminPanel } from "./AdminPanel";
import {
  canFilterBySale,
  clampPageAfterLoad,
  createInitialWorkerListState,
  formatPaginationSummary,
  getVisibleWorkerFilters,
  resetWorkerFilters,
  resolveWorkersTableStatus,
  toWorkerListQuery,
  updateWorkerFilter,
  updateWorkerPage,
  updateWorkerPageSize,
} from "./workerListState";

test("1-4. filter visibility by role: Admin and granted NVVP see Sale filter; Sale and ungranted NVVP do not", () => {
  // 1. Role-based filter visibility matrix
  assert.deepEqual(getVisibleWorkerFilters("admin"), {
    search: true,
    companyId: true,
    centerName: true,
    saleUserId: true,
  });
  assert.deepEqual(getVisibleWorkerFilters("nvvp", true), {
    search: true,
    companyId: true,
    centerName: true,
    saleUserId: true,
  });
  assert.deepEqual(getVisibleWorkerFilters("sale"), {
    search: true,
    companyId: true,
    centerName: true,
    saleUserId: false,
  });
  assert.deepEqual(getVisibleWorkerFilters("nvvp", false), {
    search: false,
    companyId: false,
    centerName: false,
    saleUserId: false,
  });

  // 2. Admin sees Sale filter in rendered UI
  assert.equal(canFilterBySale("admin"), true);
  const adminHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "workers",
      currentUserId: "admin-1",
      role: "admin",
      hasWorkerListGrant: false,
      notify: () => undefined,
    })
  );
  assert.match(adminHtml, /Lọc theo Sale phụ trách/);

  // 3. NVVP with grant sees Sale filter in rendered UI
  assert.equal(canFilterBySale("nvvp", true), true);
  const nvvpHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "workers",
      currentUserId: "nvvp-1",
      role: "nvvp",
      hasWorkerListGrant: true,
      notify: () => undefined,
    })
  );
  assert.match(nvvpHtml, /Lọc theo Sale phụ trách/);

  // 4. Sale does NOT see Sale filter in rendered UI and never sends saleUserId in query
  assert.equal(canFilterBySale("sale"), false);
  const saleHtml = renderToStaticMarkup(
    createElement(AdminPanel, {
      view: "workers",
      currentUserId: "sale-1",
      role: "sale",
      hasWorkerListGrant: false,
      canDelete: false,
      notify: () => undefined,
    })
  );
  assert.doesNotMatch(saleHtml, /Lọc theo Sale phụ trách/);
});

test("5-8. changing search, companyId, centerName, or saleUserId resets page to 1", () => {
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

  // 7. centerName resets page to 1
  const afterCenter = updateWorkerFilter({ ...afterCompany, page: 2 }, "centerName", "Bac Ninh");
  assert.equal(afterCenter.page, 1);
  assert.equal(afterCenter.filters.centerName, "Bac Ninh");

  // 8. saleUserId resets page to 1
  const afterSale = updateWorkerFilter({ ...afterCenter, page: 5 }, "saleUserId", "sale-1");
  assert.equal(afterSale.page, 1);
  assert.equal(afterSale.filters.saleUserId, "sale-1");
});

test("9. changing pageSize resets page to 1", () => {
  const state = {
    ...createInitialWorkerListState(),
    page: 4,
    filters: { search: "090", companyId: "comp-1", centerName: "BN", saleUserId: "sale-1" },
  };
  const updated = updateWorkerPageSize(state, 50);
  assert.equal(updated.page, 1);
  assert.equal(updated.pageSize, 50);
  assert.deepEqual(updated.filters, state.filters);
});

test("10. changing page preserves active filters and builds accurate Backend query", () => {
  const filtered = {
    page: 1,
    pageSize: 20 as const,
    filters: {
      search: "  Tran Thi B  ",
      companyId: "comp-2",
      centerName: "  Hai Phong  ",
      saleUserId: "sale-2",
    },
  };
  const moved = updateWorkerPage(filtered, 3, 5);
  assert.equal(moved.page, 3);
  assert.equal(moved.pageSize, 20);
  assert.deepEqual(moved.filters, filtered.filters);

  assert.deepEqual(toWorkerListQuery(moved, "admin"), {
    page: 3,
    pageSize: 20,
    search: "Tran Thi B",
    companyId: "comp-2",
    centerName: "Hai Phong",
    saleUserId: "sale-2",
  });

  // For Sale role, saleUserId is never included in the query
  assert.deepEqual(toWorkerListQuery(moved, "sale"), {
    page: 3,
    pageSize: 20,
    search: "Tran Thi B",
    companyId: "comp-2",
    centerName: "Hai Phong",
  });
});

test("11. resetting filters clears all filter fields and resets page to 1", () => {
  const dirty = {
    page: 4,
    pageSize: 20 as const,
    filters: {
      search: "Hoa",
      companyId: "comp-1",
      centerName: "Bac Ninh",
      saleUserId: "sale-1",
    },
  };
  const cleared = resetWorkerFilters(dirty);
  assert.equal(cleared.page, 1);
  assert.equal(cleared.pageSize, 20);
  assert.deepEqual(cleared.filters, {
    search: "",
    companyId: "",
    centerName: "",
    saleUserId: "",
  });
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

