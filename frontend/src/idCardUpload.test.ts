import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { WorkerIdCardsStatus } from "./api";
import { shouldLeaveForm, UNSAVED_CHANGES_CONFIRM_MESSAGE } from "./formNavigation";
import {
  MAX_ID_CARD_BYTES,
  canManageIdCardInForm,
  cancelPendingIdCard,
  completeIdCardUploadFailure,
  completeIdCardUploadSuccess,
  createEmptyIdCardSlot,
  formatFileSize,
  getDisplayedIdCardUrl,
  hasPendingIdCardChanges,
  selectIdCardFile,
  sideLabel,
  startIdCardUpload,
  submitWorkerWithPendingIdCards,
  validateIdCardFile,
  type IdCardSlotState,
} from "./idCardUpload";
import * as idCardUploadModule from "./idCardUpload";
import { AssigneePicker } from "./AssigneePicker";
import { WorkerForm } from "./WorkerForm";
import { emptyWorkerForm, hasUnsavedWorkerChanges } from "./workerValidation";

const emptyIdCards: WorkerIdCardsStatus = {
  front: null,
  back: null,
};

const frontUploadedIdCards: WorkerIdCardsStatus = {
  front: {
    hasImage: true,
    mimeType: "image/jpeg",
    sizeBytes: 204800,
    uploadedAt: "2026-01-15T08:30:00.000Z",
  },
  back: null,
};

test("WorkerForm renders both ID-card sides and shows empty state when no images exist", () => {
  const html = renderToStaticMarkup(
    React.createElement(WorkerForm, {
      role: "admin",
      workerId: "w-1",
      canEdit: true,
      initialIdCards: emptyIdCards,
      notify: () => {},
      onSaved: () => {},
      onCancel: () => {},
    })
  );

  assert.match(html, /Ảnh CCCD mặt trước &amp; mặt sau/);
  assert.match(html, /CCCD mặt trước/);
  assert.match(html, /CCCD mặt sau/);
  assert.match(html, /Chưa tải ảnh/);
  assert.match(html, /Chưa có ảnh cccd mặt trước/);
  assert.match(html, /Chưa có ảnh cccd mặt sau/);
  assert.match(html, /Tải ảnh mặt trước lên/);
  assert.match(html, /Tải ảnh mặt sau lên/);
});

test("WorkerForm shows uploaded status badge and replace button when an ID-card side already has an image", () => {
  const html = renderToStaticMarkup(
    React.createElement(WorkerForm, {
      role: "nvvp",
      workerId: "w-1",
      canEdit: true,
      initialIdCards: frontUploadedIdCards,
      notify: () => {},
      onSaved: () => {},
      onCancel: () => {},
    })
  );

  assert.match(html, /Đã có ảnh \(200\.0 KB\)/);
  assert.match(html, /Thay thế ảnh mặt trước/);
  assert.match(html, /Tải ảnh mặt sau lên/);
});

test("canManageIdCardInForm and WorkerForm enforce role & permission rules for upload/replace controls", () => {
  assert.equal(canManageIdCardInForm("admin", true), true);
  assert.equal(canManageIdCardInForm("nvvp", true), true);
  assert.equal(canManageIdCardInForm("sale", true), true);
  assert.equal(canManageIdCardInForm("sale", false), false);
  assert.equal(canManageIdCardInForm("nvvp", false), false);
  assert.equal(canManageIdCardInForm("user", true), false);

  const readOnlyHtml = renderToStaticMarkup(
    React.createElement(WorkerForm, {
      role: "sale",
      workerId: "w-1",
      canEdit: false,
      initialIdCards: frontUploadedIdCards,
      notify: () => {},
      onSaved: () => {},
    })
  );
  assert.doesNotMatch(readOnlyHtml, /Tải ảnh mặt/);
  assert.doesNotMatch(readOnlyHtml, /Thay thế ảnh/);
});

test("validateIdCardFile validates MIME type, non-empty size, and <= 5MB limit", () => {
  assert.ok(validateIdCardFile(null));
  assert.equal(validateIdCardFile({ name: "front.jpg", type: "image/jpeg", size: 1024 }), null);
  assert.equal(validateIdCardFile({ name: "back.png", type: "image/png", size: MAX_ID_CARD_BYTES }), null);

  const badType = validateIdCardFile({ name: "doc.pdf", type: "application/pdf", size: 1024 });
  assert.ok(badType && badType.includes("JPEG hoặc PNG"));

  const emptyFile = validateIdCardFile({ name: "empty.jpg", type: "image/jpeg", size: 0 });
  assert.ok(emptyFile && emptyFile.includes("không được để trống"));

  const tooLarge = validateIdCardFile({
    name: "huge.png",
    type: "image/png",
    size: MAX_ID_CARD_BYTES + 1,
  });
  assert.ok(tooLarge && tooLarge.includes("5 MB"));
});

test("ID-card slot state transitions handle preview, loading, success update, and preserve existing image on upload failure", () => {
  const existingMeta = {
    hasImage: true,
    mimeType: "image/jpeg" as const,
    sizeBytes: 150000,
    uploadedAt: "2026-01-10T00:00:00.000Z",
  };
  let slot = {
    ...createEmptyIdCardSlot(existingMeta),
    currentUrl: "blob:existing-front-image",
  };

  // Invalid file selection keeps existing image and sets error
  const invalidFile = { name: "bad.gif", type: "image/gif", size: 500 };
  const rejectedSlot = selectIdCardFile(slot, invalidFile, null);
  assert.equal(rejectedSlot.currentUrl, "blob:existing-front-image");
  assert.equal(rejectedSlot.pendingFile, null);
  assert.ok(rejectedSlot.error);

  // Valid file selection sets pending preview without losing currentUrl yet
  const validFile = { name: "new-front.png", type: "image/png", size: 250000 };
  slot = selectIdCardFile(slot, validFile, "blob:pending-preview-url");
  assert.equal(slot.currentUrl, "blob:existing-front-image");
  assert.equal(slot.previewUrl, "blob:pending-preview-url");
  assert.equal(slot.error, null);

  // Start upload sets uploading state
  const uploadingSlot = startIdCardUpload(slot);
  assert.equal(uploadingSlot.uploading, true);
  assert.equal(uploadingSlot.error, null);

  // Upload failure preserves the existing displayed image (currentUrl & metadata) and pending preview
  const failedSlot = completeIdCardUploadFailure(uploadingSlot, "Lỗi mạng khi tải ảnh CCCD.");
  assert.equal(failedSlot.uploading, false);
  assert.equal(failedSlot.currentUrl, "blob:existing-front-image");
  assert.deepEqual(failedSlot.metadata, existingMeta);
  assert.equal(failedSlot.previewUrl, "blob:pending-preview-url");
  assert.equal(failedSlot.error, "Lỗi mạng khi tải ảnh CCCD.");

  // Cancel pending preview clears pending state while keeping existing displayed image
  const cancelledSlot = cancelPendingIdCard(failedSlot);
  assert.equal(cancelledSlot.currentUrl, "blob:existing-front-image");
  assert.equal(cancelledSlot.pendingFile, null);
  assert.equal(cancelledSlot.previewUrl, null);

  // Re-select and complete upload success -> updates currentUrl to new image
  const reselected = selectIdCardFile(cancelledSlot, validFile, "blob:pending-preview-url-2");
  const newMeta = {
    hasImage: true,
    mimeType: "image/png" as const,
    sizeBytes: 250000,
    uploadedAt: "2026-02-01T00:00:00.000Z",
  };
  const succeededSlot = completeIdCardUploadSuccess(reselected, newMeta, "blob:new-uploaded-image");
  assert.equal(succeededSlot.currentUrl, "blob:new-uploaded-image");
  assert.equal(succeededSlot.pendingFile, null);
  assert.equal(succeededSlot.previewUrl, null);
  assert.deepEqual(succeededSlot.metadata, newMeta);

  assert.equal(sideLabel("front"), "CCCD mặt trước");
  assert.equal(sideLabel("back"), "CCCD mặt sau");
  assert.equal(formatFileSize(1024), "1.0 KB");
});

test("submitWorkerWithPendingIdCards handles create + partial upload failure, retries only remaining pending side via PUT on Update, and closes only when all pending sides succeed", async () => {
  const frontFile = { name: "front.jpg", type: "image/jpeg", size: 120000 } as unknown as File;
  const backFile = { name: "back.png", type: "image/png", size: 140000 } as unknown as File;

  let activeWorkerId: string | undefined = undefined;
  let slots: Record<"front" | "back", IdCardSlotState> = {
    front: selectIdCardFile(createEmptyIdCardSlot(), frontFile, "blob:preview-front"),
    back: selectIdCardFile(createEmptyIdCardSlot(), backFile, "blob:preview-back"),
  };

  let postCalls = 0;
  const putCalls: string[] = [];
  const uploadedAttempts: { workerId: string; side: "front" | "back" }[] = [];
  const notifications: { kind: "error" | "success"; message: string }[] = [];
  let formClosedCount = 0;
  let shouldBackSucceed = false;

  const uploadSideSim = async (workerId: string, side: "front" | "back"): Promise<boolean> => {
    uploadedAttempts.push({ workerId, side });
    slots = { ...slots, [side]: startIdCardUpload(slots[side]) };
    if (side === "back" && !shouldBackSucceed) {
      slots = {
        ...slots,
        back: completeIdCardUploadFailure(slots.back, "Lỗi tải mặt sau"),
      };
      return false;
    }
    slots = {
      ...slots,
      [side]: completeIdCardUploadSuccess(
        slots[side],
        {
          hasImage: true,
          mimeType: side === "front" ? "image/jpeg" : "image/png",
          sizeBytes: 120000,
          uploadedAt: "2026-02-01T00:00:00.000Z",
        },
        `blob:uploaded-${side}`
      ),
    };
    return true;
  };

  // 1. First submit: creates worker (POST), front succeeds, back fails
  const firstSubmit = await submitWorkerWithPendingIdCards({
    activeWorkerId,
    slots,
    createWorker: async () => {
      postCalls += 1;
      return "w-created-101";
    },
    updateWorker: async (id) => {
      putCalls.push(id);
    },
    onWorkerCreated: (id) => {
      activeWorkerId = id;
    },
    uploadSide: uploadSideSim,
    notify: (kind, message) => notifications.push({ kind, message }),
    onAllSucceeded: () => {
      formClosedCount += 1;
    },
  });

  assert.equal(postCalls, 1);
  assert.deepEqual(putCalls, []);
  assert.equal(activeWorkerId, "w-created-101");
  assert.equal(firstSubmit.completed, false);
  assert.deepEqual(firstSubmit.failedSides, ["back"]);
  assert.equal(formClosedCount, 0, "form must remain open when a side fails");
  assert.equal(slots.front.pendingFile, null, "front succeeded so pendingFile is cleared");
  assert.equal(slots.front.currentUrl, "blob:uploaded-front");
  assert.equal(slots.back.pendingFile, backFile, "back failed so pendingFile is preserved");
  assert.equal(slots.back.error, "Lỗi tải mặt sau");
  assert.equal(notifications.at(-1)?.kind, "error");
  assert.match(notifications.at(-1)!.message, /CCCD mặt sau thất bại/);

  // 2. Second submit (user clicks Update at bottom of form while back still fails):
  //    Must call PUT (never POST again), must ONLY upload 'back' (never re-upload 'front'), and keep form open on failure
  uploadedAttempts.length = 0;
  const secondSubmit = await submitWorkerWithPendingIdCards({
    activeWorkerId,
    slots,
    createWorker: async () => {
      postCalls += 1;
      return "w-duplicate-should-not-happen";
    },
    updateWorker: async (id) => {
      putCalls.push(id);
    },
    onWorkerCreated: (id) => {
      activeWorkerId = id;
    },
    uploadSide: uploadSideSim,
    notify: (kind, message) => notifications.push({ kind, message }),
    onAllSucceeded: () => {
      formClosedCount += 1;
    },
  });

  assert.equal(postCalls, 1, "must never call POST a second time");
  assert.deepEqual(putCalls, ["w-created-101"]);
  assert.deepEqual(uploadedAttempts, [{ workerId: "w-created-101", side: "back" }], "only pending back side is retried");
  assert.equal(secondSubmit.completed, false);
  assert.equal(formClosedCount, 0, "form stays open when retry fails");
  assert.equal(slots.back.pendingFile, backFile, "back pendingFile is still kept for another retry");
  assert.equal(slots.front.currentUrl, "blob:uploaded-front", "front image is preserved");

  // 3. Third submit (user clicks Update again and back upload now succeeds):
  //    Calls PUT, uploads only 'back', clears pending state, and closes form (onAllSucceeded called)
  shouldBackSucceed = true;
  uploadedAttempts.length = 0;
  const thirdSubmit = await submitWorkerWithPendingIdCards({
    activeWorkerId,
    slots,
    createWorker: async () => {
      postCalls += 1;
      return "w-duplicate-should-not-happen";
    },
    updateWorker: async (id) => {
      putCalls.push(id);
    },
    onWorkerCreated: (id) => {
      activeWorkerId = id;
    },
    uploadSide: uploadSideSim,
    notify: (kind, message) => notifications.push({ kind, message }),
    onAllSucceeded: () => {
      formClosedCount += 1;
    },
  });

  assert.equal(postCalls, 1);
  assert.deepEqual(putCalls, ["w-created-101", "w-created-101"]);
  assert.deepEqual(uploadedAttempts, [{ workerId: "w-created-101", side: "back" }]);
  assert.equal(thirdSubmit.completed, true);
  assert.deepEqual(thirdSubmit.failedSides, []);
  assert.equal(slots.back.pendingFile, null);
  assert.equal(slots.back.currentUrl, "blob:uploaded-back");
  assert.equal(formClosedCount, 1, "form closes once all pending sides succeed");
});

test("Create (Page 1) and Edit (Page 2) forms both render unified 2-column Người phụ trách picker with SALE/NVVP columns, role:id keys, and role-specific permissions", () => {
  const sampleSales = [
    { id: "sale-a", fullName: "Sáng", email: "salea@example.test" },
    { id: "sale-b", fullName: "Sale B", email: "saleb@example.test" },
  ];
  const sampleNvvps = [
    { id: "nvvp-1", fullName: "123", email: "123@gmail.com" },
    { id: "nvvp-2", fullName: "nam", email: "nam@gmail.com" },
    { id: "nvvp-3", fullName: "Sáng", email: "cccd@gmail.com" },
  ];
  const currentNvvpUser = { id: "nvvp-3", fullName: "Sáng", email: "cccd@gmail.com" };

  // 1a. Admin Create form (Page 1 untouched): ONE unified field "Người phụ trách" with 2 columns (SALE | NVVP), -- Chưa phân công --, role:id keys
  const adminCreateHtml = renderToStaticMarkup(
    React.createElement(WorkerForm, {
      role: "admin",
      hasWorkerListGrant: false,
      canEdit: true,
      initialSales: sampleSales,
      initialNvvps: sampleNvvps,
      initialAssigneePickerOpen: true,
      notify: () => {},
      onSaved: () => {},
      onCancel: () => {},
    })
  );
  assert.match(adminCreateHtml, /Người phụ trách/);
  assert.doesNotMatch(adminCreateHtml, /<span>Sale phụ trách<\/span>/);
  assert.doesNotMatch(adminCreateHtml, /<span>NVVP phụ trách<\/span>/);
  assert.match(adminCreateHtml, /data-assignee-key=""[^>]*><span>-- Chưa phân công --<\/span>/);
  assert.match(adminCreateHtml, /role="group" aria-label="SALE"/);
  assert.match(adminCreateHtml, /role="group" aria-label="NVVP"/);
  assert.match(adminCreateHtml, /data-assignee-key="sale:sale-a"/);
  assert.match(adminCreateHtml, /data-assignee-key="sale:sale-b"/);
  assert.match(adminCreateHtml, /data-assignee-key="nvvp:nvvp-1"/);
  assert.match(adminCreateHtml, /data-assignee-key="nvvp:nvvp-2"/);
  assert.match(adminCreateHtml, /data-assignee-key="nvvp:nvvp-3"/);
  assert.doesNotMatch(adminCreateHtml, /Trung tâm/);
  assert.doesNotMatch(adminCreateHtml, /Số bảo hiểm/);
  assert.doesNotMatch(adminCreateHtml, /Ghi chú bảo hiểm/);

  // 1b. Admin Edit form (Page 2): unified 2-column Người phụ trách for Sale-owned, NVVP-owned, and Unassigned profiles
  const adminEditSaleHtml = renderToStaticMarkup(
    React.createElement(WorkerForm, {
      role: "admin",
      hasWorkerListGrant: false,
      workerId: "w-edit-sale",
      canEdit: true,
      initialSales: sampleSales,
      initialNvvps: sampleNvvps,
      initialValues: { saleUserId: "sale-b", nvvpUserId: "" },
      initialAssigneePickerOpen: true,
      notify: () => {},
      onSaved: () => {},
      onCancel: () => {},
    })
  );
  assert.match(adminEditSaleHtml, /Người phụ trách/);
  assert.doesNotMatch(adminEditSaleHtml, /<span>Sale phụ trách<\/span>/);
  assert.doesNotMatch(adminEditSaleHtml, /<span>NVVP phụ trách<\/span>/);
  assert.match(adminEditSaleHtml, /data-assignee-value="sale:sale-b"/);
  assert.match(adminEditSaleHtml, /SALE · Sale B \(saleb@example\.test\)/);
  assert.match(adminEditSaleHtml, /role="group" aria-label="SALE"/);
  assert.match(adminEditSaleHtml, /role="group" aria-label="NVVP"/);
  assert.match(adminEditSaleHtml, /data-assignee-key=""[^>]*><span>-- Chưa phân công --<\/span>/);

  const adminEditNvvpHtml = renderToStaticMarkup(
    React.createElement(WorkerForm, {
      role: "admin",
      hasWorkerListGrant: false,
      workerId: "w-edit-nvvp",
      canEdit: true,
      initialSales: sampleSales,
      initialNvvps: sampleNvvps,
      initialValues: { saleUserId: "", nvvpUserId: "nvvp-3" },
      notify: () => {},
      onSaved: () => {},
      onCancel: () => {},
    })
  );
  assert.match(adminEditNvvpHtml, /data-assignee-value="nvvp:nvvp-3"/);
  assert.match(adminEditNvvpHtml, /NVVP · Sáng \(cccd@gmail\.com\)/);

  const adminEditUnassignedHtml = renderToStaticMarkup(
    React.createElement(WorkerForm, {
      role: "admin",
      hasWorkerListGrant: false,
      workerId: "w-edit-none",
      canEdit: true,
      initialSales: sampleSales,
      initialNvvps: sampleNvvps,
      initialValues: { saleUserId: "", nvvpUserId: "" },
      notify: () => {},
      onSaved: () => {},
      onCancel: () => {},
    })
  );
  assert.match(adminEditUnassignedHtml, /data-assignee-value=""/);
  assert.match(adminEditUnassignedHtml, /-- Chưa phân công --/);

  // 2. NVVP (with and without grant) Create & Edit forms
  for (const hasWorkerListGrant of [true, false] as const) {
    const createHtml = renderToStaticMarkup(
      React.createElement(WorkerForm, {
        role: "nvvp",
        hasWorkerListGrant,
        currentUser: currentNvvpUser,
        canEdit: true,
        initialSales: sampleSales,
        initialAssigneePickerOpen: true,
        notify: () => {},
        onSaved: () => {},
        onCancel: () => {},
      })
    );
    assert.match(createHtml, /Người phụ trách/);
    assert.match(createHtml, /data-assignee-value="nvvp:nvvp-3"/);
    assert.match(createHtml, /NVVP · Sáng \(cccd@gmail\.com\)/);
    assert.match(createHtml, /data-assignee-key="nvvp:nvvp-3"/);
    assert.doesNotMatch(createHtml, /data-assignee-key="nvvp:nvvp-2"/, "NVVP must not pick another NVVP");
    if (hasWorkerListGrant) {
      assert.match(createHtml, /data-assignee-key="sale:sale-a"/);
    } else {
      assert.doesNotMatch(createHtml, /data-assignee-key="sale:sale-a"/);
    }

    // Edit form (Page 2): unified AssigneePicker enforcing exact NVVP permissions
    const editOwnHtml = renderToStaticMarkup(
      React.createElement(WorkerForm, {
        role: "nvvp",
        hasWorkerListGrant,
        currentUser: currentNvvpUser,
        workerId: "w-nvvp-1",
        canEdit: true,
        initialSales: sampleSales,
        initialValues: { saleUserId: "", nvvpUserId: "nvvp-3" },
        initialAssigneePickerOpen: true,
        notify: () => {},
        onSaved: () => {},
        onCancel: () => {},
      })
    );
    assert.match(editOwnHtml, /Người phụ trách/);
    assert.doesNotMatch(editOwnHtml, /<span>Sale phụ trách<\/span>/);
    assert.doesNotMatch(editOwnHtml, /<span>NVVP phụ trách<\/span>/);
    assert.match(editOwnHtml, /data-assignee-value="nvvp:nvvp-3"/);
    assert.match(editOwnHtml, /NVVP · Sáng \(cccd@gmail\.com\)/);
    assert.doesNotMatch(editOwnHtml, /data-assignee-key="nvvp:nvvp-2"/, "NVVP must never pick another NVVP in edit mode");
    if (hasWorkerListGrant) {
      assert.match(editOwnHtml, /data-assignee-key="sale:sale-a"/);
      assert.match(editOwnHtml, /data-assignee-key="" disabled=""/, "NVVP cannot unassign an existing NVVP owner");
    } else {
      assert.match(editOwnHtml, /aria-label="Người phụ trách"[^>]*disabled=""/, "Ungranted NVVP sees read-only picker in edit mode");
      assert.doesNotMatch(editOwnHtml, /data-assignee-key="sale:sale-a"/);
    }
  }

  // 2b. Granted NVVP editing a Sale-owned profile: can switch Sale or clear Sale, CANNOT assign any NVVP
  const grantedNvvpEditSaleHtml = renderToStaticMarkup(
    React.createElement(WorkerForm, {
      role: "nvvp",
      hasWorkerListGrant: true,
      currentUser: currentNvvpUser,
      workerId: "w-sale-owned",
      canEdit: true,
      initialSales: sampleSales,
      initialNvvps: sampleNvvps,
      initialValues: { saleUserId: "sale-a", nvvpUserId: "" },
      initialAssigneePickerOpen: true,
      notify: () => {},
      onSaved: () => {},
      onCancel: () => {},
    })
  );
  assert.match(grantedNvvpEditSaleHtml, /data-assignee-value="sale:sale-a"/);
  assert.match(grantedNvvpEditSaleHtml, /SALE · Sáng \(salea@example\.test\)/);
  assert.match(grantedNvvpEditSaleHtml, /data-assignee-key="sale:sale-b"/);
  assert.doesNotMatch(grantedNvvpEditSaleHtml, /data-assignee-key="nvvp:/, "Granted NVVP must not assign any NVVP when editing a Sale profile");
  assert.match(grantedNvvpEditSaleHtml, /Chỉ Admin được phân công NVVP/);

  // 3. Loading & error states on AssigneePicker (preserves current assignee key during slow load)
  const loadingExistingHtml = renderToStaticMarkup(
    React.createElement(AssigneePicker, {
      value: "sale:sale-a",
      sales: [],
      nvvps: [],
      allowUnassigned: true,
      showSaleColumn: true,
      loading: true,
      error: "Không thể tải danh sách.",
      onRetry: () => {},
      onChange: () => {},
    })
  );
  assert.match(loadingExistingHtml, /data-assignee-value="sale:sale-a"/);
  assert.match(loadingExistingHtml, /SALE · Đang tải\.\.\./);
  assert.match(loadingExistingHtml, /Đang tải danh sách người phụ trách/);
  assert.match(loadingExistingHtml, /Không thể tải danh sách\./);
  assert.match(loadingExistingHtml, /Thử lại/);

  // 4. Sale never sees Người phụ trách, Sale phụ trách, or NVVP phụ trách in either Create or Edit mode
  for (const editId of [undefined, "w-sale-edit"] as const) {
    const blockedHtml = renderToStaticMarkup(
      React.createElement(WorkerForm, {
        role: "sale",
        hasWorkerListGrant: false,
        workerId: editId,
        canEdit: true,
        initialSales: sampleSales,
        initialNvvps: sampleNvvps,
        initialValues: { saleUserId: "sale-b", nvvpUserId: "" },
        notify: () => {},
        onSaved: () => {},
        onCancel: () => {},
      })
    );
    assert.doesNotMatch(blockedHtml, /Người phụ trách/);
    assert.doesNotMatch(blockedHtml, /Sale phụ trách/);
    assert.doesNotMatch(blockedHtml, /NVVP phụ trách/);
  }
  assert.equal("shouldDeferSaleTransfer" in idCardUploadModule, false);
});

test("Selecting a new ID-card replaces the preview in the SAME frame, enables Update, removes confirm-replace/cancel-pick buttons, and triggers unsaved warning on leave", () => {
  const existingMeta = {
    hasImage: true,
    mimeType: "image/jpeg" as const,
    sizeBytes: 180000,
    uploadedAt: "2026-01-10T00:00:00.000Z",
  };
  const oldFrontSlot: IdCardSlotState = {
    ...createEmptyIdCardSlot(existingMeta),
    currentUrl: "blob:old-front-image",
  };
  const newFrontFile = { name: "new-front.png", type: "image/png", size: 220000 } as unknown as File;
  const replacedFrontSlot = selectIdCardFile(oldFrontSlot, newFrontFile, "blob:new-front-preview");

  // 1 & 2. Preview replaces old image in the same slot (no immediate upload) while keeping currentUrl in state
  assert.equal(getDisplayedIdCardUrl(oldFrontSlot), "blob:old-front-image");
  assert.equal(getDisplayedIdCardUrl(replacedFrontSlot), "blob:new-front-preview");
  assert.equal(replacedFrontSlot.currentUrl, "blob:old-front-image");
  assert.equal(replacedFrontSlot.uploading, false);

  const workerValues = {
    ...emptyWorkerForm,
    fullName: "Nguyễn Văn A",
    dateOfBirth: "1995-05-20",
    phone: "0901234567",
    gender: "male" as const,
  };

  // Render edit form where text fields are UNCHANGED and ONLY front image has a pending replacement
  const html = renderToStaticMarkup(
    React.createElement(WorkerForm, {
      role: "sale",
      workerId: "w-1",
      canEdit: true,
      initialValues: workerValues,
      initialSlots: {
        front: replacedFrontSlot,
        back: createEmptyIdCardSlot(null),
      },
      notify: () => {},
      onSaved: () => {},
      onCancel: () => {},
    })
  );

  // Only ONE <img> is shown (the new preview), old image URL is NOT shown simultaneously
  const imgMatches = html.match(/<img class="id-card-thumb"[^>]*>/g) ?? [];
  assert.equal(imgMatches.length, 1, "must render only one image in the frame, not old and new simultaneously");
  assert.match(html, /src="blob:new-front-preview"/);
  assert.doesNotMatch(html, /src="blob:old-front-image"/);

  // Keeps Phóng to ảnh & Thay thế ảnh, removes Xác nhận thay thế ảnh & Hủy chọn
  assert.match(html, /Phóng to ảnh/);
  assert.match(html, /Thay thế ảnh mặt trước/);
  assert.doesNotMatch(html, /Xác nhận thay thế ảnh/);
  assert.doesNotMatch(html, /Xác nhận tải ảnh lên/);
  assert.doesNotMatch(html, /Hủy chọn/);

  // 3. Update button is ENABLED even though text fields did not change
  assert.match(html, /<button class="button button-primary">Cập nhật<\/button>/);

  // Source confirms WorkerForm no longer has an immediate upload confirm handler
  const workerFormSource = readFileSync(new URL("./WorkerForm.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(workerFormSource, /handleConfirmUpload/);
  assert.doesNotMatch(workerFormSource, /Xác nhận thay thế ảnh/);

  // 4 & 9. Leaving form while pending image exists triggers unsaved-changes confirmation; cancelling keeps old image
  const slots = { front: replacedFrontSlot, back: createEmptyIdCardSlot(null) };
  const dirty = hasUnsavedWorkerChanges({
    currentValues: workerValues,
    initialValues: workerValues,
    hasPendingIdCards: hasPendingIdCardChanges(slots),
    includeSale: false,
  });
  assert.equal(dirty, true);
  const prompted: string[] = [];
  assert.equal(
    shouldLeaveForm(dirty, (msg) => {
      prompted.push(msg);
      return false;
    }),
    false
  );
  assert.deepEqual(prompted, [UNSAVED_CHANGES_CONFIRM_MESSAGE]);
  assert.equal(shouldLeaveForm(dirty, () => true), true);

  // Discarding pending preview restores old image display
  const revertedSlot = cancelPendingIdCard(replacedFrontSlot);
  assert.equal(getDisplayedIdCardUrl(revertedSlot), "blob:old-front-image");
});

test("Replacing BOTH ID-card sides with unchanged fields skips PUT, handles partial failure without reporting full success, and succeeds on retry", async () => {
  const oldFrontMeta = {
    hasImage: true,
    mimeType: "image/jpeg" as const,
    sizeBytes: 100000,
    uploadedAt: "2026-01-01T00:00:00.000Z",
  };
  const oldBackMeta = {
    hasImage: true,
    mimeType: "image/jpeg" as const,
    sizeBytes: 110000,
    uploadedAt: "2026-01-01T00:00:00.000Z",
  };
  const newFrontFile = { name: "front-v2.png", type: "image/png", size: 150000 } as unknown as File;
  const newBackFile = { name: "back-v2.jpg", type: "image/jpeg", size: 160000 } as unknown as File;

  let slots: Record<"front" | "back", IdCardSlotState> = {
    front: selectIdCardFile(
      { ...createEmptyIdCardSlot(oldFrontMeta), currentUrl: "blob:old-front" },
      newFrontFile,
      "blob:preview-front-v2"
    ),
    back: selectIdCardFile(
      { ...createEmptyIdCardSlot(oldBackMeta), currentUrl: "blob:old-back" },
      newBackFile,
      "blob:preview-back-v2"
    ),
  };

  let putCalls = 0;
  const uploads: string[] = [];
  const notifications: { kind: "error" | "success"; message: string }[] = [];
  let closedCount = 0;
  let allowBack = false;

  const uploadSideSim = async (_workerId: string, side: "front" | "back"): Promise<boolean> => {
    uploads.push(side);
    slots = { ...slots, [side]: startIdCardUpload(slots[side]) };
    if (side === "back" && !allowBack) {
      slots = { ...slots, back: completeIdCardUploadFailure(slots.back, "Lỗi máy chủ khi tải mặt sau.") };
      return false;
    }
    slots = {
      ...slots,
      [side]: completeIdCardUploadSuccess(
        slots[side],
        {
          hasImage: true,
          mimeType: side === "front" ? "image/png" : "image/jpeg",
          sizeBytes: side === "front" ? 150000 : 160000,
          uploadedAt: "2026-03-01T00:00:00.000Z",
        },
        `blob:saved-${side}-v2`
      ),
    };
    return true;
  };

  // First Update click: text fields unchanged -> skipUpdateWorker: true (NO PUT), front succeeds, back fails
  const first = await submitWorkerWithPendingIdCards({
    activeWorkerId: "w-99",
    slots,
    skipUpdateWorker: true,
    createWorker: async () => {
      throw new Error("must not POST");
    },
    updateWorker: async () => {
      putCalls += 1;
    },
    onWorkerCreated: () => {},
    uploadSide: uploadSideSim,
    notify: (kind, message) => notifications.push({ kind, message }),
    onAllSucceeded: () => {
      closedCount += 1;
    },
  });

  assert.equal(putCalls, 0, "must not call PUT /workers/:id when only images changed");
  assert.deepEqual(uploads, ["front", "back"]);
  assert.equal(first.completed, false);
  assert.deepEqual(first.succeededSides, ["front"]);
  assert.deepEqual(first.failedSides, ["back"]);
  assert.equal(closedCount, 0, "must not close or report success when one side failed");
  assert.equal(slots.front.pendingFile, null);
  assert.equal(slots.front.currentUrl, "blob:saved-front-v2");
  assert.equal(slots.back.pendingFile, newBackFile, "failed back side stays pending for retry");
  assert.equal(slots.back.currentUrl, "blob:old-back", "old back image is preserved on failure");
  assert.equal(slots.back.error, "Lỗi máy chủ khi tải mặt sau.");
  assert.equal(notifications.at(-1)?.kind, "error");
  assert.match(notifications.at(-1)!.message, /Đã lưu CCCD mặt trước, nhưng tải CCCD mặt sau thất bại/);

  // Second Update click: still skipUpdateWorker: true (NO PUT), retries ONLY back, then reports success & returns to list
  allowBack = true;
  uploads.length = 0;
  const second = await submitWorkerWithPendingIdCards({
    activeWorkerId: "w-99",
    slots,
    skipUpdateWorker: true,
    createWorker: async () => {
      throw new Error("must not POST");
    },
    updateWorker: async () => {
      putCalls += 1;
    },
    onWorkerCreated: () => {},
    uploadSide: uploadSideSim,
    notify: (kind, message) => notifications.push({ kind, message }),
    onAllSucceeded: () => {
      closedCount += 1;
    },
  });

  assert.equal(putCalls, 0, "must still not call redundant PUT on image-only retry");
  assert.deepEqual(uploads, ["back"], "must only upload remaining pending back side");
  assert.equal(second.completed, true);
  assert.deepEqual(second.succeededSides, ["back"]);
  assert.deepEqual(second.failedSides, []);
  assert.equal(slots.back.pendingFile, null);
  assert.equal(slots.back.currentUrl, "blob:saved-back-v2");
  assert.equal(closedCount, 1);
  assert.equal(notifications.at(-1)?.kind, "success");
});
