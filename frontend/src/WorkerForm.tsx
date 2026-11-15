import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from "react";

import {
  api,
  getErrorMessage,
  type Company,
  type IdCardMetadata,
  type IdCardSide,
  type PageResult,
  type Role,
  type SaleOption,
  type WorkerIdCardsStatus,
  type WorkerProfile,
} from "./api";
import {
  ID_CARD_SIDES,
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
import {
  emptyWorkerForm,
  maxLengths,
  toWorkerPayload,
  validateWorkerForm,
  type WorkerFormErrors,
  type WorkerFormValues,
} from "./workerValidation";

type Props = {
  role: Role;
  workerId?: string;
  canEdit?: boolean;
  initialIdCards?: WorkerIdCardsStatus;
  notify: (kind: "error" | "success", message: string) => void;
  onSaved: () => void;
  onCancel?: () => void;
};

function fromProfile(profile: WorkerProfile): WorkerFormValues {
  const text = (value: string | null | undefined) => value ?? "";
  return {
    fullName: profile.fullName,
    dateOfBirth: text(profile.dateOfBirth),
    phone: profile.phone,
    gender: profile.gender,
    saleUserId: text(profile.saleUserId),
    centerName: text(profile.centerName),
    companyId: text(profile.companyId),
    insuranceNumber: text(profile.insuranceNumber),
    insuranceNote: text(profile.insuranceNote),
    nationalId: text(profile.nationalId),
    idIssueDate: text(profile.idIssueDate),
    idIssuePlace: text(profile.idIssuePlace),
    permanentAddress: text(profile.permanentAddress),
    bankName: text(profile.bankName),
    bankAccountNumber: text(profile.bankAccountNumber),
    note: text(profile.note),
  };
}

export function WorkerForm({
  role,
  workerId,
  canEdit = true,
  initialIdCards,
  notify,
  onSaved,
  onCancel,
}: Props) {
  const isAdmin = role === "admin";
  const canManageIdCard = canManageIdCardInForm(role, canEdit);
  const [activeWorkerId, setActiveWorkerId] = useState<string | undefined>(workerId);
  const [values, setValues] = useState<WorkerFormValues>(emptyWorkerForm);
  const [errors, setErrors] = useState<WorkerFormErrors>({});
  const [companies, setCompanies] = useState<Company[]>([]);
  const [sales, setSales] = useState<SaleOption[]>([]);
  const [loading, setLoading] = useState(Boolean(workerId && !initialIdCards));
  const [saving, setSaving] = useState(false);
  const [zoomed, setZoomed] = useState<{ side: IdCardSide; url: string } | null>(null);
  const [slots, setSlots] = useState<Record<IdCardSide, IdCardSlotState>>(() => ({
    front: createEmptyIdCardSlot(initialIdCards?.front ?? null),
    back: createEmptyIdCardSlot(initialIdCards?.back ?? null),
  }));

  const objectUrlsRef = useRef<Set<string>>(new Set());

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
    api
      .get<PageResult<Company>>("/companies", { params: { page: 1, pageSize: 100 } })
      .then((response) => active && setCompanies(response.data.items))
      .catch((error) => active && notify("error", getErrorMessage(error)));
    if (isAdmin) {
      api
        .get<{ items: SaleOption[] }>("/workers/sales")
        .then((response) => {
          if (active) setSales(response.data.items);
        })
        .catch((error) => active && notify("error", getErrorMessage(error)));
    }
    return () => {
      active = false;
    };
  }, [isAdmin, notify]);

  useEffect(() => {
    if (!workerId) return;
    let active = true;
    setLoading(true);
    api
      .get<WorkerProfile>(`/workers/${workerId}`)
      .then(async (response) => {
        if (!active) return;
        setValues(fromProfile(response.data));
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
          onCancel?.();
        }
      })
      .finally(() => active && setLoading(false));
    return () => {
      active = false;
    };
  }, [workerId, notify, onCancel]);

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

  function handleCancelPending(side: IdCardSide) {
    setSlots((current) => {
      revokeObjectUrl(current[side].previewUrl);
      return {
        ...current,
        [side]: cancelPendingIdCard(current[side]),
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

  async function handleConfirmUpload(side: IdCardSide) {
    const pendingFile = slots[side].pendingFile;
    if (!activeWorkerId || !pendingFile) return;

    const ok = await uploadSideForWorker(activeWorkerId, side, pendingFile);
    if (ok) {
      notify("success", `Đã tải lên ${sideLabel(side)}.`);
    } else {
      notify("error", `Không thể tải lên ${sideLabel(side)}. Vui lòng kiểm tra thông báo lỗi.`);
    }
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    const found = validateWorkerForm(values);
    setErrors(found);
    if (Object.keys(found).length > 0) {
      notify("error", "Vui lòng kiểm tra lại các trường được đánh dấu.");
      return;
    }
    setSaving(true);
    try {
      const payload = toWorkerPayload(values, isAdmin);
      await submitWorkerWithPendingIdCards({
        activeWorkerId,
        slots,
        createWorker: async () => {
          const created = await api.post<{ id: string }>("/workers", payload);
          return created.data.id;
        },
        updateWorker: async (targetId) => {
          await api.put(`/workers/${targetId}`, payload);
        },
        onWorkerCreated: (createdId) => {
          setActiveWorkerId(createdId);
        },
        uploadSide: (targetId, side, file) => uploadSideForWorker(targetId, side, file),
        notify,
        onAllSucceeded: (wasCreated) => {
          if (wasCreated) {
            setValues(emptyWorkerForm);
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

  if (loading) return <div className="empty-state">Đang tải hồ sơ...</div>;

  return (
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
        {field("centerName", "Trung tâm")}
        <label className="field">
          <span>Công ty</span>
          <select value={values.companyId} disabled={!canEdit} onChange={(event) => set("companyId", event.target.value)}>
            <option value="">-- Không chọn --</option>
            {companies.map((company) => <option key={company.id} value={company.id}>{company.name}</option>)}
          </select>
        </label>
        {isAdmin && (
          <label className="field">
            <span>Sale phụ trách</span>
            <select value={values.saleUserId} disabled={!canEdit} onChange={(event) => set("saleUserId", event.target.value)}>
              <option value="">-- Không chọn --</option>
              {sales.map((sale) => <option key={sale.id} value={sale.id}>{sale.fullName} ({sale.email})</option>)}
            </select>
          </label>
        )}
        {field("insuranceNumber", "Số bảo hiểm")}
        {field("nationalId", "CCCD/CMND", { inputMode: "numeric" })}
        {field("idIssueDate", "Ngày cấp", { type: "date" })}
        {field("idIssuePlace", "Nơi cấp")}
        {field("permanentAddress", "Địa chỉ thường trú", { wide: true })}
        {field("bankName", "Ngân hàng")}
        {field("bankAccountNumber", "Số tài khoản", { inputMode: "numeric" })}
        {field("insuranceNote", "Ghi chú bảo hiểm", { wide: true })}
        {field("note", "Ghi chú", { wide: true })}
      </div>

      <section className="id-card-section" aria-label="Ảnh căn cước công dân">
        <h3>Ảnh CCCD mặt trước & mặt sau</h3>
        <p className="id-card-hint">Chỉ chấp nhận ảnh JPEG hoặc PNG, dung lượng tối đa 5 MB mỗi mặt.</p>
        <div className="id-card-grid">
          {ID_CARD_SIDES.map((side) => {
            const slot = slots[side];
            const label = sideLabel(side);
            const hasUploadedImage = Boolean(slot.currentUrl || slot.metadata?.hasImage);

            return (
              <div className="id-card-box" key={side} aria-label={label}>
                <div className="id-card-header">
                  <strong>{label}</strong>
                  <span className={hasUploadedImage ? "status-pill" : "id-card-status-empty"}>
                    {hasUploadedImage
                      ? `Đã có ảnh${slot.metadata?.sizeBytes ? ` (${formatFileSize(slot.metadata.sizeBytes)})` : ""}`
                      : "Chưa tải ảnh"}
                  </span>
                </div>

                {slot.currentUrl ? (
                  <div className="id-card-preview-wrap">
                    <img className="id-card-thumb" src={slot.currentUrl} alt={label} />
                    <button
                      type="button"
                      className="button button-quiet"
                      onClick={() => setZoomed({ side, url: slot.currentUrl! })}
                    >
                      Phóng to ảnh
                    </button>
                  </div>
                ) : hasUploadedImage ? (
                  <div className="id-card-empty">Đã lưu ảnh {label.toLowerCase()} trên hệ thống.</div>
                ) : (
                  <div className="id-card-empty">Chưa có ảnh {label.toLowerCase()}.</div>
                )}

                {slot.previewUrl && slot.pendingFile && (
                  <div className="id-card-pending" aria-label={`Xem trước ${label}`}>
                    <small>
                      Xem trước ảnh mới chọn: <strong>{slot.pendingFile.name}</strong> ({formatFileSize(slot.pendingFile.size)})
                    </small>
                    <img className="id-card-thumb" src={slot.previewUrl} alt={`Xem trước ${label}`} />
                    <div className="admin-actions">
                      {activeWorkerId ? (
                        <button
                          type="button"
                          className="button button-primary"
                          disabled={slot.uploading}
                          onClick={() => void handleConfirmUpload(side)}
                        >
                          {slot.uploading
                            ? "Đang tải ảnh lên..."
                            : hasUploadedImage
                              ? "Xác nhận thay thế ảnh"
                              : "Xác nhận tải ảnh lên"}
                        </button>
                      ) : (
                        <small>Ảnh sẽ được tải lên khi bạn bấm Lưu / Tạo hồ sơ.</small>
                      )}
                      <button
                        type="button"
                        className="button button-quiet"
                        disabled={slot.uploading}
                        onClick={() => handleCancelPending(side)}
                      >
                        Hủy chọn
                      </button>
                    </div>
                  </div>
                )}

                {slot.uploading && <p className="id-card-loading" role="status">Đang tải ảnh lên...</p>}
                {slot.error && <small className="field-error" role="alert">{slot.error}</small>}

                {canManageIdCard && (
                  <div className="admin-actions">
                    <label className="button button-quiet id-card-upload-label">
                      {hasUploadedImage ? `Thay thế ảnh ${side === "front" ? "mặt trước" : "mặt sau"}` : `Tải ảnh ${side === "front" ? "mặt trước" : "mặt sau"} lên`}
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
          <button className="button button-primary" disabled={saving}>
            {saving ? "Đang lưu..." : activeWorkerId ? "Cập nhật" : "Tạo hồ sơ"}
          </button>
        )}
        {onCancel && <button type="button" className="button button-quiet" onClick={onCancel}>Hủy</button>}
      </div>
    </form>
  );
}
