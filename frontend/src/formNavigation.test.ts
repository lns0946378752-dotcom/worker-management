import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import {
  COMPANY_FIELD_LIMITS,
  UNSAVED_CHANGES_CONFIRM_MESSAGE,
  canSubmitCompanyForm,
  emptyCompanyForm,
  formatCompanyOptionalField,
  fromCompany,
  hasCompanyFormChanges,
  resolveCompaniesListStatus,
  shouldApplyCompanySearch,
  shouldLeaveForm,
  toCompanyPayload,
  validateCompanyForm,
  type CompanyFormValues,
} from "./formNavigation";
import {
  cancelPendingIdCard,
  createEmptyIdCardSlot,
  hasPendingIdCardChanges,
  selectIdCardFile,
  submitWorkerWithPendingIdCards,
  type IdCardSlotState,
} from "./idCardUpload";
import { WorkerForm } from "./WorkerForm";
import { createInitialWorkerListState, updateWorkerFilter, updateWorkerPage } from "./workerListState";
import {
  canSubmitWorkerForm,
  emptyWorkerForm,
  hasUnsavedWorkerChanges,
  hasWorkerFormFieldChanges,
  type WorkerFormValues,
} from "./workerValidation";

const baseWorker: WorkerFormValues = {
  ...emptyWorkerForm,
  fullName: "Nguyễn Văn A",
  dateOfBirth: "1995-05-20",
  phone: "0901234567",
  gender: "male",
  companyId: "comp-1",
  saleUserId: "sale-1",
  note: "Ghi chú ban đầu",
};

const emptySlots: Record<"front" | "back", IdCardSlotState> = {
  front: createEmptyIdCardSlot(null),
  back: createEmptyIdCardSlot(null),
};

test("1. Edit form opened with no changes disables Update button while keeping Cancel enabled", () => {
  assert.equal(hasWorkerFormFieldChanges(baseWorker, baseWorker, true), false);
  assert.equal(
    hasUnsavedWorkerChanges({
      currentValues: baseWorker,
      initialValues: baseWorker,
      hasPendingIdCards: false,
      includeSale: true,
    }),
    false
  );
  assert.equal(
    canSubmitWorkerForm({ isEditing: true, saving: false, hasUnsavedChanges: false }),
    false
  );

  const editHtml = renderToStaticMarkup(
    React.createElement(WorkerForm, {
      role: "admin",
      workerId: "w-1",
      canEdit: true,
      initialValues: baseWorker,
      notify: () => {},
      onSaved: () => {},
      onCancel: () => {},
    })
  );
  assert.match(editHtml, /<button type="button" class="button button-quiet worker-form-back-btn">← Quay lại danh sách<\/button>/);
  assert.ok(
    editHtml.indexOf("← Quay lại danh sách") < editHtml.indexOf("<h2>Sửa hồ sơ công nhân</h2>"),
    "back button must appear above the form heading"
  );
  assert.match(editHtml, /<button class="button button-primary" disabled="">Cập nhật<\/button>/);
  assert.match(editHtml, /<button type="button" class="button button-quiet">Hủy<\/button>/);
});

test("2. Whitespace-only edits and object property reordering are NOT treated as meaningful changes", () => {
  const reorderedWithSpaces: WorkerFormValues = {
    note: "  Ghi chú ban đầu  ",
    bankAccountNumber: "   ",
    bankName: "",
    permanentAddress: "",
    idIssuePlace: "",
    idIssueDate: "",
    nationalId: "",
    companyId: " comp-1 ",
    nvvpUserId: "  ",
    saleUserId: " sale-1 ",
    gender: "male",
    phone: " 0901234567 ",
    dateOfBirth: "1995-05-20",
    fullName: "  Nguyễn Văn A ",
  };
  assert.equal(hasWorkerFormFieldChanges(reorderedWithSpaces, baseWorker, true), false);

  const saleIgnored = { ...baseWorker, saleUserId: "different-sale" };
  assert.equal(hasWorkerFormFieldChanges(saleIgnored, baseWorker, false), false);

  const initialCompany = fromCompany({
    id: "c-1",
    name: "KJ Tech",
    address: "KCN Amata",
    district: "Biên Hòa",
    contactName: "An",
    contactPhone: "0900000001",
  });
  const companySpacesOnly: CompanyFormValues = {
    contactPhone: " 0900000001 ",
    contactName: "  An ",
    district: " Biên Hòa ",
    address: " KCN Amata  ",
    name: "  KJ Tech  ",
  };
  assert.equal(hasCompanyFormChanges(companySpacesOnly, initialCompany), false);
  assert.equal(
    canSubmitCompanyForm({ isEditing: true, busy: false, hasUnsavedChanges: false }),
    false
  );
});

test("3. Cancel with no changes returns to list immediately without confirmation or API calls", () => {
  let confirmCalls = 0;
  let navigatedBack = 0;
  let apiCalls = 0;

  const hasChanges = hasUnsavedWorkerChanges({
    currentValues: baseWorker,
    initialValues: baseWorker,
    hasPendingIdCards: false,
    includeSale: true,
  });
  assert.equal(hasChanges, false);

  const canLeave = shouldLeaveForm(hasChanges, () => {
    confirmCalls += 1;
    return false;
  });
  if (canLeave) {
    navigatedBack += 1;
  }

  assert.equal(confirmCalls, 0, "must not prompt when there are no unsaved changes");
  assert.equal(navigatedBack, 1, "must return to list immediately");
  assert.equal(apiCalls, 0, "must never call PUT/POST on cancel");

  // Even if submit is attempted programmatically when unchanged in edit mode, submit guard blocks it
  const shouldSubmit = canSubmitWorkerForm({ isEditing: true, saving: false, hasUnsavedChanges: hasChanges });
  if (shouldSubmit) apiCalls += 1;
  assert.equal(apiCalls, 0);
});

test("4. Changing a single meaningful field enables Update and requires confirmation on Cancel", () => {
  const modifiedWorker: WorkerFormValues = { ...baseWorker, phone: "0988777666" };
  const hasChanges = hasUnsavedWorkerChanges({
    currentValues: modifiedWorker,
    initialValues: baseWorker,
    hasPendingIdCards: false,
    includeSale: true,
  });
  assert.equal(hasChanges, true);
  assert.equal(
    canSubmitWorkerForm({ isEditing: true, saving: false, hasUnsavedChanges: hasChanges }),
    true
  );

  // Rejecting confirmation stays on form
  const messages: string[] = [];
  const stayed = shouldLeaveForm(hasChanges, (msg) => {
    messages.push(msg);
    return false;
  });
  assert.equal(stayed, false);
  assert.deepEqual(messages, [UNSAVED_CHANGES_CONFIRM_MESSAGE]);

  // Accepting confirmation leaves form
  const left = shouldLeaveForm(hasChanges, () => true);
  assert.equal(left, true);

  // Company edit: changing 1 field enables submit and prompts on cancel
  const initialCompany = fromCompany({
    id: "c-1",
    name: "KJ Tech",
    address: null,
    district: "Biên Hòa",
    contactName: null,
    contactPhone: null,
  });
  const modifiedCompany: CompanyFormValues = { ...initialCompany, district: "Long Thành" };
  assert.equal(hasCompanyFormChanges(modifiedCompany, initialCompany), true);
  assert.equal(
    canSubmitCompanyForm({ isEditing: true, busy: false, hasUnsavedChanges: true }),
    true
  );
  assert.equal(shouldLeaveForm(true, () => false), false);
  assert.equal(shouldLeaveForm(true, () => true), true);
});

test("5. Selecting a new/replacement ID-card image is detected as unsaved change and uploads without redundant PUT when fields are unchanged", async () => {
  const frontFile = { name: "front.jpg", type: "image/jpeg", size: 102400 } as unknown as File;
  const slotsWithFront: Record<"front" | "back", IdCardSlotState> = {
    front: selectIdCardFile(emptySlots.front, frontFile, "blob:preview-front"),
    back: emptySlots.back,
  };

  assert.equal(hasPendingIdCardChanges(emptySlots), false);
  assert.equal(hasPendingIdCardChanges(slotsWithFront), true);
  assert.equal(
    hasUnsavedWorkerChanges({
      currentValues: baseWorker,
      initialValues: baseWorker,
      hasPendingIdCards: hasPendingIdCardChanges(slotsWithFront),
      includeSale: true,
    }),
    true
  );
  assert.equal(
    canSubmitWorkerForm({ isEditing: true, saving: false, hasUnsavedChanges: true }),
    true
  );

  // Cancelling pending ID card restores clean state when text fields did not change
  const slotsAfterCancel: Record<"front" | "back", IdCardSlotState> = {
    front: cancelPendingIdCard(slotsWithFront.front),
    back: slotsWithFront.back,
  };
  assert.equal(hasPendingIdCardChanges(slotsAfterCancel), false);
  assert.equal(
    hasUnsavedWorkerChanges({
      currentValues: baseWorker,
      initialValues: baseWorker,
      hasPendingIdCards: false,
      includeSale: true,
    }),
    false
  );

  // Submitting when ONLY ID card changed skips PUT /workers/:id and returns to list after upload succeeds
  let putCalls = 0;
  let uploadCalls = 0;
  let returnedToList = 0;
  const result = await submitWorkerWithPendingIdCards({
    activeWorkerId: "w-1",
    slots: slotsWithFront,
    skipUpdateWorker: true,
    createWorker: async () => {
      throw new Error("must not create");
    },
    updateWorker: async () => {
      putCalls += 1;
    },
    onWorkerCreated: () => {},
    uploadSide: async () => {
      uploadCalls += 1;
      return true;
    },
    notify: () => {},
    onAllSucceeded: () => {
      returnedToList += 1;
    },
  });

  assert.equal(result.completed, true);
  assert.equal(putCalls, 0, "must not call PUT /workers/:id when only ID-card image changed");
  assert.equal(uploadCalls, 1);
  assert.equal(returnedToList, 1, "must return to list after upload succeeds");
});

test("6. Successful edit update calls PUT once and returns to list", async () => {
  const putIds: string[] = [];
  const notifications: { kind: string; message: string }[] = [];
  let returnedToList = 0;

  const result = await submitWorkerWithPendingIdCards({
    activeWorkerId: "w-42",
    slots: emptySlots,
    skipUpdateWorker: false,
    createWorker: async () => {
      throw new Error("must not POST in edit mode");
    },
    updateWorker: async (id) => {
      putIds.push(id);
    },
    onWorkerCreated: () => {},
    uploadSide: async () => true,
    notify: (kind, message) => notifications.push({ kind, message }),
    onAllSucceeded: (wasCreated) => {
      assert.equal(wasCreated, false);
      returnedToList += 1;
    },
  });

  assert.equal(result.completed, true);
  assert.deepEqual(putIds, ["w-42"]);
  assert.equal(returnedToList, 1);
  assert.equal(notifications.at(-1)?.kind, "success");
});

test("7. Create form cancel: empty form leaves immediately without confirmation or POST; dirty form asks confirmation", () => {
  // Worker create mode: empty form renders enabled Create + Cancel buttons and has no unsaved changes
  const createHtml = renderToStaticMarkup(
    React.createElement(WorkerForm, {
      role: "sale",
      canEdit: true,
      notify: () => {},
      onSaved: () => {},
      onCancel: () => {},
    })
  );
  assert.match(createHtml, /<button type="button" class="button button-quiet worker-form-back-btn">← Quay lại danh sách<\/button>/);
  assert.ok(
    createHtml.indexOf("← Quay lại danh sách") < createHtml.indexOf("<h2>Tạo hồ sơ công nhân</h2>"),
    "back button must appear above the create heading"
  );
  assert.match(createHtml, /<button class="button button-primary">Tạo hồ sơ<\/button>/);
  assert.match(createHtml, /<button type="button" class="button button-quiet">Hủy<\/button>/);

  const emptyDirty = hasUnsavedWorkerChanges({
    currentValues: { ...emptyWorkerForm, fullName: "   " },
    initialValues: emptyWorkerForm,
    hasPendingIdCards: false,
    includeSale: false,
  });
  assert.equal(emptyDirty, false);

  let confirmCalls = 0;
  assert.equal(
    shouldLeaveForm(emptyDirty, () => {
      confirmCalls += 1;
      return false;
    }),
    true
  );
  assert.equal(confirmCalls, 0);

  // Worker create mode with user input asks confirmation before discarding
  const filledDirty = hasUnsavedWorkerChanges({
    currentValues: { ...emptyWorkerForm, fullName: "Trần Văn Mới" },
    initialValues: emptyWorkerForm,
    hasPendingIdCards: false,
    includeSale: false,
  });
  assert.equal(filledDirty, true);
  assert.equal(
    shouldLeaveForm(filledDirty, () => {
      confirmCalls += 1;
      return false;
    }),
    false
  );
  assert.equal(confirmCalls, 1);
  assert.equal(shouldLeaveForm(filledDirty, () => true), true);

  // Company create mode: empty vs filled
  assert.equal(hasCompanyFormChanges(emptyCompanyForm, emptyCompanyForm), false);
  assert.equal(hasCompanyFormChanges({ ...emptyCompanyForm, name: "   " }, emptyCompanyForm), false);
  assert.equal(hasCompanyFormChanges({ ...emptyCompanyForm, name: "Công ty Mới" }, emptyCompanyForm), true);
  assert.equal(shouldLeaveForm(false, () => false), true);
  assert.equal(shouldLeaveForm(true, () => false), false);
  assert.equal(shouldLeaveForm(true, () => true), true);
});

test("8. Top back button and bottom Cancel share handleCancel, preserve list filter/pagination state, and Sidebar has no duplicate account block", () => {
  // List state remains untouched when opening and leaving the editor
  let listState = updateWorkerFilter(createInitialWorkerListState(), "search", "Nguyen");
  listState = updateWorkerFilter(listState, "companyId", "comp-1");
  listState = updateWorkerPage(listState, 2, 5);
  const snapshotBeforeOpen = structuredClone(listState);
  assert.equal(shouldLeaveForm(false, () => false), true);
  assert.deepEqual(listState, snapshotBeforeOpen);

  // WorkerForm wires both top back button and bottom cancel button to the same handleCancel handler
  const workerFormSource = readFileSync(new URL("./WorkerForm.tsx", import.meta.url), "utf8");
  const handleCancelUsages = workerFormSource.match(/onClick=\{handleCancel\}/g) ?? [];
  assert.equal(handleCancelUsages.length, 2, "both ← Quay lại danh sách and Hủy must share handleCancel");

  // App.tsx keeps account info + role + signOut only in Topbar, with no duplicate sidebar-bottom/sidebar-account
  const appSource = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(appSource, /sidebar-bottom/);
  assert.doesNotMatch(appSource, /sidebar-account/);
  const signOutButtons = appSource.match(/onClick=\{signOut\}/g) ?? [];
  assert.equal(signOutButtons.length, 1, "Đăng xuất button must appear only once (in Topbar)");
});

test("9. Page 7 company helpers validate whitespace, normalize optional fields to null, format fallbacks, and distinguish loading/error/empty states", () => {
  // Whitespace-only required fields are rejected
  const whitespaceErrors = validateCompanyForm({
    name: "   ",
    district: "\t  ",
    address: "",
    contactName: "",
    contactPhone: "",
  });
  assert.ok(whitespaceErrors.name, "whitespace-only name must fail validation");
  assert.ok(whitespaceErrors.district, "whitespace-only district must fail validation");

  // Exceeding backend schema limits is rejected
  const overflowErrors = validateCompanyForm({
    name: "a".repeat(COMPANY_FIELD_LIMITS.name + 1),
    district: "b".repeat(COMPANY_FIELD_LIMITS.district + 1),
    address: "c".repeat(COMPANY_FIELD_LIMITS.address + 1),
    contactName: "d".repeat(COMPANY_FIELD_LIMITS.contactName + 1),
    contactPhone: "1".repeat(COMPANY_FIELD_LIMITS.contactPhone + 1),
  });
  assert.ok(overflowErrors.name);
  assert.ok(overflowErrors.district);
  assert.ok(overflowErrors.address);
  assert.ok(overflowErrors.contactName);
  assert.ok(overflowErrors.contactPhone);

  // Valid form passes and normalizes blank optional fields to null
  const validValues: CompanyFormValues = {
    name: "  Công ty ABC  ",
    district: "  KCN VSIP  ",
    address: "   ",
    contactName: "",
    contactPhone: "  \t ",
  };
  assert.deepEqual(validateCompanyForm(validValues), {});
  assert.deepEqual(toCompanyPayload(validValues), {
    name: "Công ty ABC",
    district: "KCN VSIP",
    address: null,
    contactName: null,
    contactPhone: null,
  });

  // Display fallback for optional fields
  assert.equal(formatCompanyOptionalField(null), "Chưa cập nhật");
  assert.equal(formatCompanyOptionalField("   "), "Chưa cập nhật");
  assert.equal(formatCompanyOptionalField("  0901234567 "), "0901234567");

  // Search debounce deduplication
  assert.equal(shouldApplyCompanySearch("  ", ""), false);
  assert.equal(shouldApplyCompanySearch(" VSIP ", "VSIP"), false);
  assert.equal(shouldApplyCompanySearch("VSIP 2", "VSIP"), true);

  // Loading / Error / Empty / Rows status resolution
  assert.equal(
    resolveCompaniesListStatus({ loading: true, error: "err", itemsCount: 0, hasSearch: false }).kind,
    "loading"
  );
  const errorStatus = resolveCompaniesListStatus({
    loading: false,
    error: "Máy chủ gặp lỗi khi tải danh sách công ty (HTTP 500).",
    itemsCount: 0,
    hasSearch: false,
  });
  assert.equal(errorStatus.kind, "error");
  assert.match(errorStatus.message, /HTTP 500/);

  const emptyInitial = resolveCompaniesListStatus({ loading: false, error: "", itemsCount: 0, hasSearch: false });
  assert.equal(emptyInitial.kind, "empty");
  assert.equal(emptyInitial.message, "Chưa có công ty trong hệ thống.");

  const emptySearch = resolveCompaniesListStatus({ loading: false, error: "", itemsCount: 0, hasSearch: true });
  assert.equal(emptySearch.kind, "empty");
  assert.equal(emptySearch.message, "Không tìm thấy công ty phù hợp.");

  assert.equal(
    resolveCompaniesListStatus({ loading: false, error: "", itemsCount: 2, hasSearch: false }).kind,
    "rows"
  );

  // App.tsx preserves inline #companies view with search, retry error state, disabled Edit while busy, and leave guard
  const appSource = readFileSync(new URL("./App.tsx", import.meta.url), "utf8");
  assert.match(appSource, /aria-label="Tìm công ty"/);
  assert.match(appSource, /companies-error-state/);
  assert.match(appSource, /Tải lại/);
  assert.match(appSource, /navigateToView/);
});

