import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type { WorkerIdCardsStatus } from "./api";
import {
  MAX_ID_CARD_BYTES,
  canManageIdCardInForm,
  cancelPendingIdCard,
  completeIdCardUploadFailure,
  completeIdCardUploadSuccess,
  createEmptyIdCardSlot,
  formatFileSize,
  selectIdCardFile,
  sideLabel,
  startIdCardUpload,
  submitWorkerWithPendingIdCards,
  validateIdCardFile,
  type IdCardSlotState,
} from "./idCardUpload";
import { WorkerForm } from "./WorkerForm";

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

