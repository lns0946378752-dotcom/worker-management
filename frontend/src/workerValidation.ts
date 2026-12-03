import type { Role, WorkerGender, WorkerProfile, WorkerProfileInput } from "./api";

export type WorkerFormValues = {
  fullName: string;
  dateOfBirth: string;
  phone: string;
  gender: WorkerGender | "";
  saleUserId: string;
  nvvpUserId: string;
  companyId: string;
  nationalId: string;
  idIssueDate: string;
  idIssuePlace: string;
  permanentAddress: string;
  bankName: string;
  bankAccountNumber: string;
  note: string;
};

export type WorkerFormErrors = Partial<Record<keyof WorkerFormValues, string>>;

export const emptyWorkerForm: WorkerFormValues = {
  fullName: "",
  dateOfBirth: "",
  phone: "",
  gender: "",
  saleUserId: "",
  nvvpUserId: "",
  companyId: "",
  nationalId: "",
  idIssueDate: "",
  idIssuePlace: "",
  permanentAddress: "",
  bankName: "",
  bankAccountNumber: "",
  note: "",
};

export const maxLengths = {
  fullName: 120,
  phone: 30,
  nationalId: 12,
  idIssuePlace: 160,
  permanentAddress: 300,
  bankName: 120,
  bankAccountNumber: 30,
  note: 1000,
} as const;

export function canAssignSaleInForm(role: Role, hasWorkerListGrant = false): boolean {
  if (role === "admin") return true;
  if (role === "nvvp") return hasWorkerListGrant === true;
  return false;
}

export function canAssignNvvpInForm(role: Role): boolean {
  return role === "admin";
}

export function canShowNvvpFieldInForm(role: Role): boolean {
  return role === "admin" || role === "nvvp";
}

export type AssigneeKey = "" | `sale:${string}` | `nvvp:${string}`;

export function encodeWorkerAssigneeKey(
  values: Pick<WorkerFormValues, "saleUserId" | "nvvpUserId">
): AssigneeKey {
  const saleId = values.saleUserId.trim().toLowerCase();
  if (saleId) return `sale:${saleId}`;
  const nvvpId = values.nvvpUserId.trim().toLowerCase();
  if (nvvpId) return `nvvp:${nvvpId}`;
  return "";
}

export function decodeWorkerAssigneeKey(key: string): { saleUserId: string; nvvpUserId: string } {
  const trimmed = key.trim();
  if (trimmed.startsWith("sale:")) {
    const id = trimmed.slice("sale:".length).trim().toLowerCase();
    return { saleUserId: id, nvvpUserId: "" };
  }
  if (trimmed.startsWith("nvvp:")) {
    const id = trimmed.slice("nvvp:".length).trim().toLowerCase();
    return { saleUserId: "", nvvpUserId: id };
  }
  return { saleUserId: "", nvvpUserId: "" };
}

export function deduplicateAssigneeGroups<
  TSale extends { id: string; fullName: string; email: string },
  TNvvp extends { id: string; fullName: string; email: string },
>(rawSales: TSale[], rawNvvps: TNvvp[]): { sales: TSale[]; nvvps: TNvvp[] } {
  const normalizedSales = normalizeAssigneeOptions<TSale>(rawSales);
  const seenIds = new Set(normalizedSales.map((item) => item.id));
  const normalizedNvvps = normalizeAssigneeOptions<TNvvp>(rawNvvps).filter((item) => {
    if (seenIds.has(item.id)) return false;
    seenIds.add(item.id);
    return true;
  });
  return { sales: normalizedSales, nvvps: normalizedNvvps };
}

export function formatSelectedAssigneeLabel(
  key: AssigneeKey,
  sales: { id: string; fullName: string; email: string }[],
  nvvps: { id: string; fullName: string; email: string }[],
  options?: { loading?: boolean }
): string {
  if (!key) return "-- Chưa phân công --";
  if (key.startsWith("sale:")) {
    const id = key.slice("sale:".length).toLowerCase();
    const match = sales.find((item) => item.id.toLowerCase() === id);
    if (match) return match.email ? `SALE · ${match.fullName} (${match.email})` : `SALE · ${match.fullName}`;
    if (options?.loading) return "SALE · Đang tải...";
    return `SALE · ${id}`;
  }
  if (key.startsWith("nvvp:")) {
    const id = key.slice("nvvp:".length).toLowerCase();
    const match = nvvps.find((item) => item.id.toLowerCase() === id);
    if (match) return match.email ? `NVVP · ${match.fullName} (${match.email})` : `NVVP · ${match.fullName}`;
    if (options?.loading) return "NVVP · Đang tải...";
    return `NVVP · ${id}`;
  }
  return "-- Chưa phân công --";
}

export function normalizeAssigneeOptions<T extends { id: string; fullName: string; email: string }>(
  raw: unknown
): T[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const normalized: T[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim().toLowerCase() : "";
    const fullName = typeof record.fullName === "string" ? record.fullName.trim() : "";
    const email = typeof record.email === "string" ? record.email.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    normalized.push({ ...(item as T), id, fullName: fullName || email || id, email });
  }
  return normalized;
}

export function fromWorkerProfile(profile: WorkerProfile): WorkerFormValues {
  const text = (value: string | null | undefined) => value ?? "";
  return {
    fullName: profile.fullName,
    dateOfBirth: text(profile.dateOfBirth),
    phone: profile.phone,
    gender: profile.gender,
    saleUserId: text(profile.saleUserId),
    nvvpUserId: text(profile.nvvpUserId),
    companyId: text(profile.companyId),
    nationalId: text(profile.nationalId),
    idIssueDate: text(profile.idIssueDate),
    idIssuePlace: text(profile.idIssuePlace),
    permanentAddress: text(profile.permanentAddress),
    bankName: text(profile.bankName),
    bankAccountNumber: text(profile.bankAccountNumber),
    note: text(profile.note),
  };
}

function isRealDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

export function isAtLeastAge(isoDateStr: string, minYears: number, today = new Date()): boolean {
  const [year, month, day] = isoDateStr.split("-").map(Number);
  const todayYear = today.getUTCFullYear();
  const todayMonth = today.getUTCMonth() + 1;
  const todayDay = today.getUTCDate();
  let age = todayYear - year;
  if (todayMonth < month || (todayMonth === month && todayDay < day)) {
    age -= 1;
  }
  return age >= minYears;
}

/** Mirrors the backend workerProfileSchema; the server stays the authority. */
export function validateWorkerForm(values: WorkerFormValues, today = new Date()): WorkerFormErrors {
  const errors: WorkerFormErrors = {};
  const v = (key: keyof WorkerFormValues) => values[key].trim();

  if (!v("fullName")) errors.fullName = "Vui lòng nhập họ tên.";
  else if (v("fullName").length > maxLengths.fullName) errors.fullName = `Tối đa ${maxLengths.fullName} ký tự.`;

  const dob = v("dateOfBirth");
  if (!dob) errors.dateOfBirth = "Vui lòng nhập ngày sinh.";
  else if (!isRealDate(dob)) errors.dateOfBirth = "Ngày sinh không hợp lệ.";
  else if (dob < "1900-01-01" || !isAtLeastAge(dob, 16, today)) {
    errors.dateOfBirth = "Người lao động phải đủ 16 tuổi trở lên.";
  }

  const phone = v("phone");
  if (!phone) errors.phone = "Vui lòng nhập số điện thoại.";
  else if (phone.length < 7 || phone.length > maxLengths.phone) errors.phone = "Số điện thoại phải từ 7 đến 30 ký tự.";

  if (!values.gender) errors.gender = "Vui lòng chọn giới tính.";

  const nationalId = v("nationalId");
  if (nationalId && !/^\d{9,12}$/.test(nationalId)) errors.nationalId = "CCCD/CMND gồm 9 đến 12 chữ số.";

  const issueDate = v("idIssueDate");
  if (issueDate && !isRealDate(issueDate)) errors.idIssueDate = "Ngày cấp không hợp lệ.";

  const account = v("bankAccountNumber");
  if (account && !/^\d{6,30}$/.test(account)) errors.bankAccountNumber = "Số tài khoản gồm 6 đến 30 chữ số.";

  for (const key of ["idIssuePlace", "permanentAddress", "bankName", "note"] as const) {
    if (v(key).length > maxLengths[key]) errors[key] = `Tối đa ${maxLengths[key]} ký tự.`;
  }
  return errors;
}

const orNull = (value: string) => value.trim() || null;

export function toWorkerPayload(
  values: WorkerFormValues,
  includeSale = true,
  includeNvvp = false
): WorkerProfileInput {
  const payload: WorkerProfileInput = {
    fullName: values.fullName.trim(),
    dateOfBirth: values.dateOfBirth.trim(),
    phone: values.phone.trim(),
    gender: values.gender as WorkerGender,
    companyId: orNull(values.companyId),
    nationalId: orNull(values.nationalId),
    idIssueDate: orNull(values.idIssueDate),
    idIssuePlace: orNull(values.idIssuePlace),
    permanentAddress: orNull(values.permanentAddress),
    bankName: orNull(values.bankName),
    bankAccountNumber: orNull(values.bankAccountNumber),
    note: orNull(values.note),
  };
  if (includeSale) payload.saleUserId = orNull(values.saleUserId);
  if (includeNvvp) payload.nvvpUserId = orNull(values.nvvpUserId);
  return payload;
}

const WORKER_COMPARED_BASE_KEYS: readonly (keyof WorkerFormValues)[] = [
  "fullName",
  "dateOfBirth",
  "phone",
  "gender",
  "companyId",
  "nationalId",
  "idIssueDate",
  "idIssuePlace",
  "permanentAddress",
  "bankName",
  "bankAccountNumber",
  "note",
] as const;

export function normalizeWorkerFormValues(
  values: WorkerFormValues,
  includeSale = true,
  includeNvvp = false
): WorkerFormValues {
  return {
    fullName: values.fullName.trim(),
    dateOfBirth: values.dateOfBirth.trim(),
    phone: values.phone.trim(),
    gender: values.gender,
    saleUserId: includeSale ? values.saleUserId.trim().toLowerCase() : "",
    nvvpUserId: includeNvvp ? values.nvvpUserId.trim().toLowerCase() : "",
    companyId: values.companyId.trim(),
    nationalId: values.nationalId.trim(),
    idIssueDate: values.idIssueDate.trim(),
    idIssuePlace: values.idIssuePlace.trim(),
    permanentAddress: values.permanentAddress.trim(),
    bankName: values.bankName.trim(),
    bankAccountNumber: values.bankAccountNumber.trim(),
    note: values.note.trim(),
  };
}

export function hasWorkerFormFieldChanges(
  current: WorkerFormValues,
  initial: WorkerFormValues,
  includeSale = true,
  includeNvvp = false
): boolean {
  const normalizedCurrent = normalizeWorkerFormValues(current, includeSale, includeNvvp);
  const normalizedInitial = normalizeWorkerFormValues(initial, includeSale, includeNvvp);
  if (WORKER_COMPARED_BASE_KEYS.some((key) => normalizedCurrent[key] !== normalizedInitial[key])) {
    return true;
  }
  if (includeSale && normalizedCurrent.saleUserId !== normalizedInitial.saleUserId) {
    return true;
  }
  return includeNvvp && normalizedCurrent.nvvpUserId !== normalizedInitial.nvvpUserId;
}

export function hasUnsavedWorkerChanges(options: {
  currentValues: WorkerFormValues;
  initialValues: WorkerFormValues;
  hasPendingIdCards: boolean;
  includeSale?: boolean;
  includeNvvp?: boolean;
}): boolean {
  if (options.hasPendingIdCards) return true;
  return hasWorkerFormFieldChanges(
    options.currentValues,
    options.initialValues,
    options.includeSale ?? true,
    options.includeNvvp ?? false
  );
}

export function canSubmitWorkerForm(options: {
  isEditing: boolean;
  saving: boolean;
  hasUnsavedChanges: boolean;
}): boolean {
  if (options.saving) return false;
  if (options.isEditing) return options.hasUnsavedChanges;
  return true;
}
