import type { IdCardMetadata, IdCardSide, Role } from "./api";

export const MAX_ID_CARD_BYTES = 5 * 1024 * 1024; // 5 MB
export const ID_CARD_SIDES: readonly IdCardSide[] = ["front", "back"] as const;

export type FileLike = {
  name?: string;
  type: string;
  size: number;
};

export type IdCardSlotState = {
  metadata: IdCardMetadata | null;
  currentUrl: string | null;
  pendingFile: File | null;
  previewUrl: string | null;
  uploading: boolean;
  error: string | null;
};

export function sideLabel(side: IdCardSide): string {
  return side === "front" ? "CCCD mặt trước" : "CCCD mặt sau";
}

export function canManageIdCardInForm(role: Role, canEdit = true): boolean {
  if (!canEdit) return false;
  return role === "admin" || role === "nvvp" || role === "sale";
}

export function validateIdCardFile(file: FileLike | null | undefined): string | null {
  if (!file || file.size <= 0) {
    return "Tệp ảnh CCCD không được để trống.";
  }
  if (file.size > MAX_ID_CARD_BYTES) {
    return "Ảnh CCCD không được vượt quá 5 MB.";
  }
  if (file.type !== "image/jpeg" && file.type !== "image/png") {
    return "Chỉ chấp nhận ảnh định dạng JPEG hoặc PNG.";
  }
  return null;
}

export function createEmptyIdCardSlot(metadata: IdCardMetadata | null = null): IdCardSlotState {
  return {
    metadata,
    currentUrl: null,
    pendingFile: null,
    previewUrl: null,
    uploading: false,
    error: null,
  };
}

export function selectIdCardFile(
  slot: IdCardSlotState,
  file: FileLike,
  previewUrl: string | null
): IdCardSlotState {
  const validationError = validateIdCardFile(file);
  if (validationError) {
    return {
      ...slot,
      pendingFile: null,
      previewUrl: null,
      error: validationError,
    };
  }
  return {
    ...slot,
    pendingFile: file as File,
    previewUrl,
    error: null,
  };
}

export function cancelPendingIdCard(slot: IdCardSlotState): IdCardSlotState {
  return {
    ...slot,
    pendingFile: null,
    previewUrl: null,
    error: null,
  };
}

export function startIdCardUpload(slot: IdCardSlotState): IdCardSlotState {
  return {
    ...slot,
    uploading: true,
    error: null,
  };
}

export function completeIdCardUploadSuccess(
  _slot: IdCardSlotState,
  metadata: IdCardMetadata,
  newCurrentUrl: string
): IdCardSlotState {
  return {
    metadata,
    currentUrl: newCurrentUrl,
    pendingFile: null,
    previewUrl: null,
    uploading: false,
    error: null,
  };
}

export function completeIdCardUploadFailure(
  slot: IdCardSlotState,
  errorMessage: string
): IdCardSlotState {
  // Keeps currentUrl and metadata intact when upload fails
  return {
    ...slot,
    uploading: false,
    error: errorMessage,
  };
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function hasPendingIdCardChanges(
  slots: Record<IdCardSide, IdCardSlotState>
): boolean {
  return ID_CARD_SIDES.some((side) => slots[side].pendingFile !== null);
}

export function getDisplayedIdCardUrl(slot: IdCardSlotState): string | null {
  return slot.previewUrl ?? slot.currentUrl;
}

export async function submitWorkerWithPendingIdCards(options: {
  activeWorkerId?: string;
  slots: Record<IdCardSide, IdCardSlotState>;
  skipUpdateWorker?: boolean;
  createWorker: () => Promise<string>;
  updateWorker: (workerId: string) => Promise<void>;
  onWorkerCreated: (createdId: string) => void;
  uploadSide: (workerId: string, side: IdCardSide, file: File) => Promise<boolean>;
  notify: (kind: "error" | "success", message: string) => void;
  onAllSucceeded: (wasCreated: boolean) => void;
}): Promise<{ workerId: string; succeededSides: IdCardSide[]; failedSides: IdCardSide[]; completed: boolean }> {
  const isCreating = !options.activeWorkerId;
  let targetWorkerId = options.activeWorkerId;

  if (!targetWorkerId) {
    targetWorkerId = await options.createWorker();
    options.onWorkerCreated(targetWorkerId);
  } else if (!options.skipUpdateWorker) {
    await options.updateWorker(targetWorkerId);
  }

  const succeededSides: IdCardSide[] = [];
  const failedSides: IdCardSide[] = [];
  for (const side of ID_CARD_SIDES) {
    const pendingFile = options.slots[side].pendingFile;
    if (pendingFile) {
      const ok = await options.uploadSide(targetWorkerId, side, pendingFile);
      if (ok) {
        succeededSides.push(side);
      } else {
        failedSides.push(side);
      }
    }
  }

  if (failedSides.length > 0) {
    const failedLabels = failedSides.map((s) => sideLabel(s)).join(" và ");
    const succeededLabels = succeededSides.map((s) => sideLabel(s)).join(" và ");
    let message: string;
    if (isCreating) {
      message = succeededSides.length > 0
        ? `Đã tạo hồ sơ công nhân và lưu ${succeededLabels}, nhưng tải ${failedLabels} thất bại. Vui lòng nhấn Cập nhật để thử lại.`
        : `Đã tạo hồ sơ công nhân thành công, nhưng tải ${failedLabels} thất bại. Vui lòng nhấn Cập nhật để thử lại.`;
    } else if (options.skipUpdateWorker) {
      message = succeededSides.length > 0
        ? `Đã lưu ${succeededLabels}, nhưng tải ${failedLabels} thất bại. Ảnh cũ của phần lỗi vẫn được giữ nguyên. Vui lòng nhấn Cập nhật để thử lại.`
        : `Tải ${failedLabels} thất bại. Ảnh cũ vẫn được giữ nguyên. Vui lòng nhấn Cập nhật để thử lại.`;
    } else {
      message = succeededSides.length > 0
        ? `Đã cập nhật thông tin hồ sơ và lưu ${succeededLabels}, nhưng tải ${failedLabels} thất bại. Vui lòng nhấn Cập nhật để thử lại.`
        : `Đã cập nhật thông tin hồ sơ, nhưng tải ${failedLabels} thất bại. Vui lòng nhấn Cập nhật để thử lại.`;
    }
    options.notify("error", message);
    return { workerId: targetWorkerId, succeededSides, failedSides, completed: false };
  }

  options.notify("success", isCreating ? "Đã tạo hồ sơ công nhân." : "Đã cập nhật hồ sơ.");
  options.onAllSucceeded(isCreating);
  return { workerId: targetWorkerId, succeededSides, failedSides: [], completed: true };
}


