import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";

import {
  api,
  getErrorMessage,
  type AssigneeOption,
  type Company,
  type IdCardMetadata,
  type IdCardSide,
  type NvvpOption,
  type PageResult,
  type Role,
  type SaleOption,
  type WorkerIdCardsStatus,
  type WorkerProfile,
} from "./api";
import { AssigneePicker } from "./AssigneePicker";
import {
  ID_CARD_SIDES,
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
import { shouldLeaveForm } from "./formNavigation";
import {
  canAssignNvvpInForm,
  canAssignSaleInForm,
  canShowNvvpFieldInForm,
  canSubmitWorkerForm,
  decodeWorkerAssigneeKey,
  emptyWorkerForm,
  encodeWorkerAssigneeKey,
  fromWorkerProfile,
  hasUnsavedWorkerChanges,
  hasWorkerFormFieldChanges,
  maxLengths,
  normalizeAssigneeOptions,
  toWorkerPayload,
  validateWorkerForm,
  type WorkerFormErrors,
  type WorkerFormValues,
} from "./workerValidation";

type Props = {
  role: Role;
  hasWorkerListGrant?: boolean;
  currentUser?: { id: string; fullName: string; email: string };
  workerId?: string;
  heading?: string;
  canEdit?: boolean;
  initialIdCards?: WorkerIdCardsStatus;
  initialSlots?: Partial<Record<IdCardSide, IdCardSlotState>>;
  initialValues?: Partial<WorkerFormValues>;
  initialSales?: SaleOption[];
  initialNvvps?: NvvpOption[];
  initialAssigneePickerOpen?: boolean;
  notify: (kind: "error" | "success", message: string) => void;
  onSaved: () => void;
  onCancel?: () => void;
};

export function WorkerForm({
  role,
  hasWorkerListGrant = false,
  currentUser,
  workerId,
  heading,
  canEdit = true,
  initialIdCards,
  initialSlots,
  initialValues,
  initialSales,
  initialNvvps,
  initialAssigneePickerOpen = false,
  notify,
  onSaved,
  onCancel,
}: Props) {
  const canAssignSale = canAssignSaleInForm(role, hasWorkerListGrant);
  const canAssignNvvp = canAssignNvvpInForm(role);
  const showNvvpField = canShowNvvpFieldInForm(role);
  const canManageIdCard = canManageIdCardInForm(role, canEdit);
  const [activeWorkerId, setActiveWorkerId] = useState<string | undefined>(workerId);
  const buildDefaultForm = (): WorkerFormValues => ({
    ...emptyWorkerForm,
    ...(role === "nvvp" && !workerId && currentUser ? { nvvpUserId: currentUser.id.toLowerCase() } : {}),
    ...initialValues,
  });
  const [values, setValues] = useState<WorkerFormValues>(buildDefaultForm);
  const [savedValues, setSavedValues] = useState<WorkerFormValues>(buildDefaultForm);
  const [errors, setErrors] = useState<WorkerFormErrors>({});
  const [companies, setCompanies] = useState<Company[]>([]);
  const [sales, setSales] = useState<SaleOption[]>(initialSales ?? []);
  const [nvvps, setNvvps] = useState<NvvpOption[]>(initialNvvps ?? []);
  const [assigneesLoading, setAssigneesLoading] = useState(
    Boolean((canAssignNvvp || canAssignSale) && !initialSales && !initialNvvps)
  );
  const [assigneesError, setAssigneesError] = useState<string | null>(null);
  const [assigneeReloadTick, setAssigneeReloadTick] = useState(0);
  const [loadedNvvpOwner, setLoadedNvvpOwner] = useState<NvvpOption | null>(null);
  const [loading, setLoading] = useState(Boolean(workerId && !initialIdCards && !initialSlots && !initialValues));
  const [saving, setSaving] = useState(false);
  const [zoomed, setZoomed] = useState<{ side: IdCardSide; url: string } | null>(null);
  const [slots, setSlots] = useState<Record<IdCardSide, IdCardSlotState>>(() => ({
    front: initialSlots?.front ?? createEmptyIdCardSlot(initialIdCards?.front ?? null),
    back: initialSlots?.back ?? createEmptyIdCardSlot(initialIdCards?.back ?? null),
  }));

  const objectUrlsRef = useRef<Set<string>>(new Set());
  const onCancelRef = useRef(onCancel);

  useEffect(() => {
    onCancelRef.current = onCancel;
  }, [onCancel]);

  function registerObjectUrl(blob: Blob): string {
    const url = URL.createObjectURL(blob);
    objectUrlsRef.current.add(url);
    return url;
  }

  function revokeObjectUrl(url: string | null | undefined) {
    if (url && objectUrlsRef.current.has(url)) {
      URL.revokeObjectURL(url);
      objectUrlsRef.current.delete(url);
    }
  }

  useEffect(() => {
    const trackedUrls = objectUrlsRef.current;
    return () => {
      for (const url of trackedUrls) {
        URL.revokeObjectURL(url);
      }
      trackedUrls.clear();
    };
  }, []);

  useEffect(() => {
    setActiveWorkerId(workerId);
  }, [workerId]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const isCanceled = (error: unknown) =>
      controller.signal.aborted ||
      (typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "ERR_CANCELED");

    api
      .get<PageResult<Company>>("/companies", { params: { page: 1, pageSize: 100 }, signal: controller.signal })
      .then((response) => {
        if (active) setCompanies(Array.isArray(response.data?.items) ? response.data.items : []);
      })
      .catch((error) => {
        if (active && !isCanceled(error)) notify("error", getErrorMessage(error));
      });

    // Unified Người phụ trách picker (Create + Edit): loads assignees with explicit loading & error state,
    // never mutating or clearing the current profile's saved assignee while loading or on fetch error.
    if (canAssignNvvp) {
      setAssigneesLoading(true);
      setAssigneesError(null);
      api
        .get<{ items: AssigneeOption[] }>("/workers/assignees", { signal: controller.signal })
        .then((response) => {
          if (!active) return;
          const rawItems = Array.isArray(response.data?.items) ? response.data.items : [];
          setSales(
            normalizeAssigneeOptions<SaleOption>(rawItems.filter((item) => item.role === "sale"))
          );
          setNvvps(
            normalizeAssigneeOptions<NvvpOption>(rawItems.filter((item) => item.role === "nvvp"))
          );
          setAssigneesError(null);
        })
        .catch((error) => {
          if (!active || isCanceled(error)) return;
          const message = getErrorMessage(error);
          setAssigneesError(message);
          notify("error", message);
        })
        .finally(() => {
          if (active) setAssigneesLoading(false);
        });
    } else if (canAssignSale) {
      setAssigneesLoading(true);
      setAssigneesError(null);
      api
        .get<{ items: SaleOption[] }>("/workers/sales", { signal: controller.signal })
        .then((response) => {
          if (!active) return;
          setSales(normalizeAssigneeOptions<SaleOption>(response.data?.items));
          setNvvps([]);
          setAssigneesError(null);
        })
        .catch((error) => {
          if (!active || isCanceled(error)) return;
          const message = getErrorMessage(error);
          setAssigneesError(message);
          notify("error", message);
        })
        .finally(() => {
          if (active) setAssigneesLoading(false);
        });
    } else {
      setSales([]);
      setNvvps([]);
      setAssigneesLoading(false);
      setAssigneesError(null);
    }

    return () => {
      active = false;
      controller.abort();
    };
  }, [canAssignSale, canAssignNvvp, assigneeReloadTick, notify]);

  useEffect(() => {
    if (!workerId) return;
    let active = true;
    setLoading(true);
    api
      .get<WorkerProfile>(`/workers/${workerId}`)
      .then(async (response) => {
        if (!active) return;
        const loadedValues = fromWorkerProfile(response.data);
        setValues(loadedValues);
        setSavedValues(loadedValues);
        if (response.data.nvvpUserId) {
          setLoadedNvvpOwner({
            id: response.data.nvvpUserId.toLowerCase(),
            fullName: response.data.nvvpFullName?.trim() || response.data.nvvpUserId,
            email: response.data.nvvpEmail?.trim() || "",
          });
        } else {
          setLoadedNvvpOwner(null);
        }
        const status = response.data.idCards ?? { front: null, back: null };
        setSlots({
          front: createEmptyIdCardSlot(status.front),
          back: createEmptyIdCardSlot(status.back),
        });

        for (const side of ID_CARD_SIDES) {
          if (status[side]?.hasImage) {
            try {
              const imageRes = await api.get<Blob>(`/workers/${workerId}/id-card/${side}`, {
                responseType: "blob",
              });
              if (!active) return;
              const blobUrl = registerObjectUrl(imageRes.data);
              setSlots((current) => ({
                ...current,
                [side]: {
                  ...current[side],
                  currentUrl: blobUrl,
                },
              }));
            } catch {
              // Keep metadata if blob fetch fails
            }
          }
        }
      })
      .catch((error) => {
        if (active) {
          notify("error", getErrorMessage(error));
          onCancelRef.current?.();
        }
      })
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [workerId, notify]);

  function set<K extends keyof WorkerFormValues>(key: K, value: WorkerFormValues[K]) {
    setValues((current) => ({ ...current, [key]: value }));
    setErrors((current) => ({ ...current, [key]: undefined }));
  }

  function handleFileChange(side: IdCardSide, event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;

    const validationError = validateIdCardFile(file);
    if (validationError) {
      setSlots((current) => {
        revokeObjectUrl(current[side].previewUrl);
        return {
          ...current,
          [side]: selectIdCardFile(current[side], file, null),
        };
      });
      notify("error", validationError);
      return;
    }

    const previewUrl = registerObjectUrl(file);
    setSlots((current) => {
      revokeObjectUrl(current[side].previewUrl);
      return {
        ...current,
        [side]: selectIdCardFile(current[side], file, previewUrl),
      };
    });
  }

  async function uploadSideForWorker(targetWorkerId: string, side: IdCardSide, file: File): Promise<boolean> {
    setSlots((current) => ({
      ...current,
      [side]: startIdCardUpload(current[side]),
    }));

    try {
      const formData = new FormData();
      formData.append("file", file);
      const response = await api.put<IdCardMetadata>(
        `/workers/${targetWorkerId}/id-card/${side}`,
        formData,
        { headers: { "Content-Type": "multipart/form-data" } }
      );
      const newCurrentUrl = registerObjectUrl(file);
      setSlots((current) => {
        revokeObjectUrl(current[side].currentUrl);
        revokeObjectUrl(current[side].previewUrl);
        return {
          ...current,
          [side]: completeIdCardUploadSuccess(current[side], response.data, newCurrentUrl),
        };
      });
      return true;
    } catch (error) {
      const message = getErrorMessage(error);
      setSlots((current) => ({
        ...current,
        [side]: completeIdCardUploadFailure(current[side], message),
      }));
      return false;
    }
  }

  const isEditing = Boolean(activeWorkerId);
  const canPickSelfNvvp = role === "nvvp" && !isEditing && Boolean(currentUser);
  const originalNvvpId = savedValues.nvvpUserId.trim().toLowerCase();
  const displayedNvvps: NvvpOption[] = (() => {
    if (canAssignNvvp) {
      if (loadedNvvpOwner && !nvvps.some((item) => item.id === loadedNvvpOwner.id)) {
        return [...nvvps, loadedNvvpOwner];
      }
      return nvvps;
    }
    if (!isEditing) {
      return currentUser
        ? [{ id: currentUser.id.toLowerCase(), fullName: currentUser.fullName, email: currentUser.email }]
        : [];
    }
    if (!originalNvvpId) return [];
    if (loadedNvvpOwner && loadedNvvpOwner.id === originalNvvpId) {
      return [loadedNvvpOwner];
    }
    if (currentUser && currentUser.id.toLowerCase() === originalNvvpId) {
      return [{ id: currentUser.id.toLowerCase(), fullName: currentUser.fullName, email: currentUser.email }];
    }
    const existingMatch = nvvps.find((item) => item.id.toLowerCase() === originalNvvpId);
    return existingMatch ? [existingMatch] : [];
  })();
  const allowUnassignedInPicker = isEditing
    ? canAssignNvvp || (canAssignSale && !originalNvvpId)
    : canAssignNvvp;
  const assigneePickerDisabled = !canEdit || (isEditing && !canAssignSale && !canAssignNvvp);
  const hasFieldChanges = hasWorkerFormFieldChanges(values, savedValues, canAssignSale, canAssignNvvp || canPickSelfNvvp);
  const hasPendingIdCards = hasPendingIdCardChanges(slots);
  const hasUnsavedChanges = hasUnsavedWorkerChanges({
    currentValues: values,
    initialValues: savedValues,
    hasPendingIdCards,
    includeSale: canAssignSale,
    includeNvvp: canAssignNvvp || canPickSelfNvvp,
  });
  const submitEnabled = canSubmitWorkerForm({
    isEditing,
    saving,
    hasUnsavedChanges,
  });

  function handleCancel() {
    if (!onCancel) return;
    if (!shouldLeaveForm(hasUnsavedChanges)) return;
    if (isEditing) {
      setValues(savedValues);
      setErrors({});
      setSlots((current) => {
        revokeObjectUrl(current.front.previewUrl);
        revokeObjectUrl(current.back.previewUrl);
        return {
          front: cancelPendingIdCard(current.front),
          back: cancelPendingIdCard(current.back),
        };
      });
    }
    onCancel();
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (isEditing && !hasUnsavedChanges) {
      return;
    }
    const found = validateWorkerForm(values);
    setErrors(found);
    if (Object.keys(found).length > 0) {
      notify("error", "Vui lòng kiểm tra lại các trường được đánh dấu.");
      return;
    }
    setSaving(true);
    try {
      const includeNvvpInPayload = canAssignNvvp || (canPickSelfNvvp && Boolean(values.nvvpUserId.trim()));
      const payload = toWorkerPayload(values, canAssignSale, includeNvvpInPayload);
      await submitWorkerWithPendingIdCards({
        activeWorkerId,
        slots,
        skipUpdateWorker: isEditing && !hasFieldChanges,
        createWorker: async () => {
          const created = await api.post<{ id: string }>("/workers", payload);
          return created.data.id;
        },
        updateWorker: async (targetId) => {
          await api.put(`/workers/${targetId}`, payload);
          setSavedValues(values);
        },
        onWorkerCreated: (createdId) => {
          setActiveWorkerId(createdId);
          setSavedValues(values);
        },
        uploadSide: (targetId, side, file) => uploadSideForWorker(targetId, side, file),
        notify,
        onAllSucceeded: () => {
          if (!workerId) {
            const resetValues = buildDefaultForm();
            setActiveWorkerId(undefined);
            setValues(resetValues);
            setSavedValues(resetValues);
            setLoadedNvvpOwner(null);
            setSlots({
              front: createEmptyIdCardSlot(null),
              back: createEmptyIdCardSlot(null),
            });
          }
          onSaved();
        },
      });
    } catch (error) {
      notify("error", getErrorMessage(error));
    } finally {
      setSaving(false);
    }
  }

  const field = (
    key: keyof WorkerFormValues,
    label: string,
    options: { type?: string; required?: boolean; inputMode?: "numeric" | "tel"; wide?: boolean } = {}
  ) => (
    <label className={options.wide ? "field field-wide" : "field"}>
      <span>{label}{options.required && " *"}</span>
      <input
        type={options.type ?? "text"}
        inputMode={options.inputMode}
        maxLength={maxLengths[key as keyof typeof maxLengths]}
        value={values[key]}
        disabled={!canEdit}
        aria-invalid={Boolean(errors[key])}
        onChange={(event) => set(key, event.target.value as never)}
      />
      {errors[key] && <small className="field-error" role="alert">{errors[key]}</small>}
    </label>
  );

  const formHeading = heading ?? (activeWorkerId ? "Sửa hồ sơ công nhân" : "Tạo hồ sơ công nhân");

  const headerBlock = (
    <div className="worker-form-header">
      {onCancel && (
        <div className="worker-form-back-row">
          <button
            type="button"
            className="button button-quiet worker-form-back-btn"
            disabled={saving}
            onClick={handleCancel}
          >
            ← Quay lại danh sách
          </button>
        </div>
      )}
      <div className="section-heading">
        <div>
          <h2>{formHeading}</h2>
          <p>Các trường có dấu * là bắt buộc.</p>
        </div>
      </div>
    </div>
  );

  if (loading) {
    return (
      <>
        {headerBlock}
        <div className="empty-state">Đang tải hồ sơ...</div>
      </>
    );
  }

  return (
    <>
      {headerBlock}
      <form className="worker-form" noValidate onSubmit={submit}>
      <div className="form-grid">
        {field("fullName", "Họ và tên", { required: true })}
        {field("dateOfBirth", "Ngày sinh", { type: "date", required: true })}
        {field("phone", "Số điện thoại", { required: true, inputMode: "tel" })}
        <label className="field">
          <span>Giới tính *</span>
          <select
            value={values.gender}
            disabled={!canEdit}
            aria-invalid={Boolean(errors.gender)}
            onChange={(event) => set("gender", event.target.value as WorkerFormValues["gender"])}
          >
            <option value="">-- Chọn --</option>
            <option value="male">Nam</option>
            <option value="female">Nữ</option>
            <option value="other">Khác</option>
          </select>
          {errors.gender && <small className="field-error" role="alert">{errors.gender}</small>}
        </label>
        <label className="field">
          <span>Công ty</span>
          <select value={values.companyId} disabled={!canEdit} onChange={(event) => set("companyId", event.target.value)}>
            <option value="">-- Không chọn --</option>
            {companies.map((company) => <option key={company.id} value={company.id}>{company.name}</option>)}
          </select>
        </label>
        {(canAssignSale || showNvvpField) && (
          <AssigneePicker
            value={encodeWorkerAssigneeKey(values)}
            sales={sales}
            nvvps={displayedNvvps}
            allowUnassigned={allowUnassignedInPicker}
            showSaleColumn={canAssignSale}
            unassignedDisabledHint={
              isEditing ? "Chỉ Admin được bỏ NVVP phụ trách" : undefined
            }
            nvvpEmptyText={
              isEditing && !canAssignNvvp ? "Chỉ Admin được phân công NVVP" : undefined
            }
            disabled={assigneePickerDisabled}
            loading={assigneesLoading}
            error={assigneesError}
            defaultOpen={initialAssigneePickerOpen}
            onRetry={() => setAssigneeReloadTick((tick) => tick + 1)}
            onChange={(nextKey) => {
              const decoded = decodeWorkerAssigneeKey(nextKey);
              setValues((current) => ({
                ...current,
                saleUserId: decoded.saleUserId,
                nvvpUserId: decoded.nvvpUserId,
              }));
              setErrors((current) => ({ ...current, saleUserId: undefined, nvvpUserId: undefined }));
            }}
          />
        )}
        {field("nationalId", "CCCD/CMND", { inputMode: "numeric" })}
        {field("idIssueDate", "Ngày cấp", { type: "date" })}
        {field("idIssuePlace", "Nơi cấp")}
        {field("permanentAddress", "Địa chỉ thường trú", { wide: true })}
        {field("bankName", "Ngân hàng")}
        {field("bankAccountNumber", "Số tài khoản", { inputMode: "numeric" })}
        {field("note", "Ghi chú", { wide: true })}
      </div>

      <section className="id-card-section" aria-label="Ảnh căn cước công dân">
        <h3>Ảnh CCCD mặt trước & mặt sau</h3>
        <p className="id-card-hint">
          Chỉ chấp nhận ảnh JPEG hoặc PNG, dung lượng tối đa 5 MB mỗi mặt. Ảnh mới chọn chỉ được lưu khi bạn nhấn {activeWorkerId ? "Cập nhật" : "Tạo hồ sơ"}.
        </p>
        <div className="id-card-grid">
          {ID_CARD_SIDES.map((side) => {
            const slot = slots[side];
            const label = sideLabel(side);
            const hasPending = Boolean(slot.pendingFile);
            const hasUploadedImage = Boolean(slot.currentUrl || slot.metadata?.hasImage);
            const displayUrl = getDisplayedIdCardUrl(slot);

            return (
              <div className="id-card-box" key={side} aria-label={label}>
                <div className="id-card-header">
                  <strong>{label}</strong>
                  <span
                    className={
                      hasPending
                        ? "id-card-status-pending"
                        : hasUploadedImage
                          ? "status-pill"
                          : "id-card-status-empty"
                    }
                  >
                    {hasPending
                      ? `Ảnh mới (chưa lưu · ${formatFileSize(slot.pendingFile!.size)})`
                      : hasUploadedImage
                        ? `Đã có ảnh${slot.metadata?.sizeBytes ? ` (${formatFileSize(slot.metadata.sizeBytes)})` : ""}`
                        : "Chưa tải ảnh"}
                  </span>
                </div>

                {displayUrl ? (
                  <div className="id-card-preview-wrap">
                    <img
                      className="id-card-thumb"
                      src={displayUrl}
                      alt={hasPending ? `Xem trước ${label}` : label}
                    />
                    {hasPending && (
                      <small className="id-card-pending-note">
                        Ảnh tạm thời: <strong>{slot.pendingFile!.name}</strong> — nhấn {activeWorkerId ? "Cập nhật" : "Tạo hồ sơ"} để lưu.
                      </small>
                    )}
                    <button
                      type="button"
                      className="button button-quiet"
                      onClick={() => setZoomed({ side, url: displayUrl })}
                    >
                      Phóng to ảnh
                    </button>
                  </div>
                ) : hasUploadedImage ? (
                  <div className="id-card-empty">Đã lưu ảnh {label.toLowerCase()} trên hệ thống.</div>
                ) : (
                  <div className="id-card-empty">Chưa có ảnh {label.toLowerCase()}.</div>
                )}

                {slot.uploading && <p className="id-card-loading" role="status">Đang tải ảnh lên...</p>}
                {slot.error && <small className="field-error" role="alert">{slot.error}</small>}

                {canManageIdCard && (
                  <div className="admin-actions">
                    <label className="button button-quiet id-card-upload-label">
                      {hasUploadedImage || hasPending
                        ? `Thay thế ảnh ${side === "front" ? "mặt trước" : "mặt sau"}`
                        : `Tải ảnh ${side === "front" ? "mặt trước" : "mặt sau"} lên`}
                      <input
                        type="file"
                        accept="image/jpeg,image/png"
                        aria-label={`Chọn tệp ${label}`}
                        disabled={slot.uploading || saving}
                        onChange={(event) => handleFileChange(side, event)}
                        hidden
                      />
                    </label>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {zoomed && (
        <div className="id-card-modal" role="dialog" aria-label={`Phóng to ${sideLabel(zoomed.side)}`} onClick={() => setZoomed(null)}>
          <div className="id-card-modal-content" onClick={(event) => event.stopPropagation()}>
            <div className="id-card-header">
              <strong>{sideLabel(zoomed.side)}</strong>
              <button type="button" className="button button-quiet" onClick={() => setZoomed(null)}>Đóng</button>
            </div>
            <img className="id-card-full" src={zoomed.url} alt={sideLabel(zoomed.side)} />
          </div>
        </div>
      )}

      <div className="admin-actions">
        {canEdit && (
          <button className="button button-primary" disabled={!submitEnabled}>
            {saving ? "Đang lưu..." : activeWorkerId ? "Cập nhật" : "Tạo hồ sơ"}
          </button>
        )}
        {onCancel && (
          <button type="button" className="button button-quiet" disabled={saving} onClick={handleCancel}>
            Hủy
          </button>
        )}
      </div>
    </form>
    </>
  );
}
