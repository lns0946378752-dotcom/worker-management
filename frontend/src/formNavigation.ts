import type { Company } from "./api";

export type CompanyFormValues = {
  name: string;
  address: string;
  district: string;
  contactName: string;
  contactPhone: string;
};

export type CompanyPayload = {
  name: string;
  address: string | null;
  district: string;
  contactName: string | null;
  contactPhone: string | null;
};

export type CompanyFormErrors = Partial<Record<keyof CompanyFormValues, string>>;

export const COMPANY_FIELD_LIMITS = {
  name: 160,
  district: 120,
  address: 240,
  contactName: 120,
  contactPhone: 30,
} as const;

export const UNSAVED_CHANGES_CONFIRM_MESSAGE =
  "Bạn có thay đổi chưa lưu. Bạn có chắc muốn rời khỏi và bỏ các thay đổi này?";

export function shouldLeaveForm(
  hasUnsavedChanges: boolean,
  confirmFn: (message: string) => boolean = (message) => window.confirm(message)
): boolean {
  if (!hasUnsavedChanges) return true;
  return confirmFn(UNSAVED_CHANGES_CONFIRM_MESSAGE);
}

export const emptyCompanyForm: CompanyFormValues = {
  name: "",
  address: "",
  district: "",
  contactName: "",
  contactPhone: "",
};

export function fromCompany(company: Company): CompanyFormValues {
  return {
    name: company.name,
    address: company.address ?? "",
    district: company.district,
    contactName: company.contactName ?? "",
    contactPhone: company.contactPhone ?? "",
  };
}

export function normalizeCompanyFormValues(values: CompanyFormValues): CompanyFormValues {
  return {
    name: values.name.trim(),
    address: values.address.trim(),
    district: values.district.trim(),
    contactName: values.contactName.trim(),
    contactPhone: values.contactPhone.trim(),
  };
}

export function validateCompanyForm(values: CompanyFormValues): CompanyFormErrors {
  const normalized = normalizeCompanyFormValues(values);
  const errors: CompanyFormErrors = {};

  if (!normalized.name) {
    errors.name = "Vui lòng nhập tên công ty.";
  } else if (normalized.name.length > COMPANY_FIELD_LIMITS.name) {
    errors.name = `Tên công ty không được vượt quá ${COMPANY_FIELD_LIMITS.name} ký tự.`;
  }

  if (!normalized.district) {
    errors.district = "Vui lòng nhập khu vực hoặc khu công nghiệp.";
  } else if (normalized.district.length > COMPANY_FIELD_LIMITS.district) {
    errors.district = `Khu vực không được vượt quá ${COMPANY_FIELD_LIMITS.district} ký tự.`;
  }

  if (normalized.address.length > COMPANY_FIELD_LIMITS.address) {
    errors.address = `Địa chỉ không được vượt quá ${COMPANY_FIELD_LIMITS.address} ký tự.`;
  }

  if (normalized.contactName.length > COMPANY_FIELD_LIMITS.contactName) {
    errors.contactName = `Nhân sự liên hệ không được vượt quá ${COMPANY_FIELD_LIMITS.contactName} ký tự.`;
  }

  if (normalized.contactPhone.length > COMPANY_FIELD_LIMITS.contactPhone) {
    errors.contactPhone = `Số điện thoại liên hệ không được vượt quá ${COMPANY_FIELD_LIMITS.contactPhone} ký tự.`;
  }

  return errors;
}

export function toCompanyPayload(values: CompanyFormValues): CompanyPayload {
  const normalized = normalizeCompanyFormValues(values);
  return {
    name: normalized.name,
    district: normalized.district,
    address: normalized.address || null,
    contactName: normalized.contactName || null,
    contactPhone: normalized.contactPhone || null,
  };
}

export function formatCompanyOptionalField(
  value: string | null | undefined,
  fallback = "Chưa cập nhật"
): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed || fallback;
}

export function shouldApplyCompanySearch(inputValue: string, appliedSearch: string): boolean {
  return inputValue.trim() !== appliedSearch.trim();
}

export function resolveCompaniesListStatus(input: {
  loading: boolean;
  error?: string | null;
  itemsCount: number;
  hasSearch: boolean;
}): { kind: "loading" | "error" | "empty" | "rows"; message: string } {
  if (input.loading) {
    return { kind: "loading", message: "Đang tải danh sách công ty..." };
  }
  if (input.error) {
    return { kind: "error", message: input.error };
  }
  if (input.itemsCount === 0) {
    return {
      kind: "empty",
      message: input.hasSearch
        ? "Không tìm thấy công ty phù hợp."
        : "Chưa có công ty trong hệ thống.",
    };
  }
  return { kind: "rows", message: "" };
}

const COMPANY_FORM_KEYS: readonly (keyof CompanyFormValues)[] = [
  "name",
  "address",
  "district",
  "contactName",
  "contactPhone",
] as const;

export function hasCompanyFormChanges(
  current: CompanyFormValues,
  initial: CompanyFormValues
): boolean {
  const normalizedCurrent = normalizeCompanyFormValues(current);
  const normalizedInitial = normalizeCompanyFormValues(initial);
  return COMPANY_FORM_KEYS.some((key) => normalizedCurrent[key] !== normalizedInitial[key]);
}

export function canSubmitCompanyForm(options: {
  isEditing: boolean;
  busy: boolean;
  hasUnsavedChanges: boolean;
}): boolean {
  if (options.busy) return false;
  if (options.isEditing) return options.hasUnsavedChanges;
  return true;
}
