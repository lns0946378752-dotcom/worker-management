import { ForeignKeyConstraintError } from "sequelize";

import { Company } from "../models/index.js";
import { HttpError } from "../utils/http-error.js";
import { getOrder, getPagination, getPaginationResponse } from "../utils/pagination.js";
import type { CompanyInput } from "../validators/schemas.js";
import { select } from "./access-repository.js";

export const COMPANY_IN_USE_MESSAGE =
  "Không thể xóa công ty đang gắn với hồ sơ công nhân, nhật ký hoặc dữ liệu liên quan.";

const SORT_COLUMNS: Record<string, string> = {
  name: "name",
  district: "district",
  createdAt: "created_at",
};

type SqlErrorShape = {
  number?: unknown;
  message?: unknown;
  parent?: { number?: unknown; message?: unknown; errors?: { number?: unknown; message?: unknown }[] };
  original?: { number?: unknown; message?: unknown; errors?: { number?: unknown; message?: unknown }[] };
};

export function escapeCompanyLike(value: string): string {
  return value.replace(/[\\%_[\]]/g, "\\$&");
}

export function normalizeOptionalCompanyText(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isCompanyForeignKeyError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  if (error instanceof ForeignKeyConstraintError) {
    return true;
  }
  const err = error as SqlErrorShape;
  const rawNumbers: unknown[] = [
    err.number,
    err.parent?.number,
    err.original?.number,
    ...(err.parent?.errors?.map((e) => e.number) ?? []),
    ...(err.original?.errors?.map((e) => e.number) ?? []),
  ];
  const numbers = rawNumbers.map((n) => Number(n)).filter((n) => Number.isFinite(n));
  if (numbers.includes(547)) {
    return true;
  }
  const combinedMessage = [
    err.message,
    err.parent?.message,
    err.original?.message,
    ...(err.parent?.errors?.map((e) => e.message) ?? []),
    ...(err.original?.errors?.map((e) => e.message) ?? []),
  ]
    .filter((m): m is string => typeof m === "string")
    .join(" ");
  return /REFERENCE constraint|FOREIGN KEY constraint/i.test(combinedMessage);
}

function mapCompanyRow(row: Record<string, unknown>) {
  return {
    id: String(row.id).toLowerCase(),
    name: String(row.name),
    address: row.address === null || row.address === undefined ? null : String(row.address),
    district: String(row.district),
    contactName: row.contact_name === null || row.contact_name === undefined ? null : String(row.contact_name),
    contactPhone: row.contact_phone === null || row.contact_phone === undefined ? null : String(row.contact_phone),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function listCompanies(query: Record<string, unknown>) {
  const pagination = getPagination(query.page, query.pageSize);
  const search = typeof query.search === "string" ? query.search.trim() : "";
  const district = typeof query.district === "string" ? query.district.trim() : "";
  const order = getOrder(query.sort, ["name", "district", "createdAt"], "name") as [string, "ASC" | "DESC"][];
  const [sortField, sortDirection] = order[0];
  const orderColumn = SORT_COLUMNS[sortField] ?? "name";
  const orderDirection = sortDirection === "DESC" ? "DESC" : "ASC";

  const conditions: string[] = [];
  const replacements: Record<string, unknown> = {
    offset: pagination.offset,
    limit: pagination.limit,
  };

  if (district) {
    conditions.push("district LIKE :districtPattern ESCAPE '\\'");
    replacements.districtPattern = `%${escapeCompanyLike(district)}%`;
  }

  if (search) {
    conditions.push(
      "(name LIKE :searchPattern ESCAPE '\\' OR district LIKE :searchPattern ESCAPE '\\' OR contact_name LIKE :searchPattern ESCAPE '\\')"
    );
    replacements.searchPattern = `%${escapeCompanyLike(search)}%`;
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  const [countRow] = await select<{ total: number }>(
    `SELECT COUNT(*) AS total FROM dbo.companies ${whereClause}`,
    replacements
  );
  const total = Number(countRow?.total ?? 0);

  const rows = await select(
    `SELECT id, name, address, district, contact_name, contact_phone, created_at, updated_at
     FROM dbo.companies
     ${whereClause}
     ORDER BY ${orderColumn} ${orderDirection}, id ASC
     OFFSET :offset ROWS FETCH NEXT :limit ROWS ONLY`,
    replacements
  );

  return {
    items: rows.map(mapCompanyRow),
    pagination: getPaginationResponse(total, pagination),
  };
}

export async function createCompany(input: CompanyInput) {
  return Company.create({
    name: input.name.trim(),
    address: normalizeOptionalCompanyText(input.address),
    district: input.district.trim(),
    contactName: normalizeOptionalCompanyText(input.contactName),
    contactPhone: normalizeOptionalCompanyText(input.contactPhone),
  });
}

export async function updateCompany(id: string, input: CompanyInput) {
  const company = await Company.findByPk(id);
  if (!company) {
    throw new HttpError(404, "Không tìm thấy công ty.");
  }

  await company.update({
    name: input.name.trim(),
    address: normalizeOptionalCompanyText(input.address),
    district: input.district.trim(),
    contactName: normalizeOptionalCompanyText(input.contactName),
    contactPhone: normalizeOptionalCompanyText(input.contactPhone),
  });
  return company;
}

export async function deleteCompany(id: string) {
  const company = await Company.findByPk(id);
  if (!company) {
    throw new HttpError(404, "Không tìm thấy công ty.");
  }

  // Worker profiles (including soft-deleted ones), vacancies, audit logs, and legacy manager assignments keep FKs to the company.
  const [usage] = await select(
    `DECLARE @n INT = 0;
     IF OBJECT_ID(N'dbo.worker_profiles', N'U') IS NOT NULL SELECT @n = @n + COUNT(*) FROM dbo.worker_profiles WHERE company_id = :id;
     IF OBJECT_ID(N'dbo.vacancies', N'U') IS NOT NULL SELECT @n = @n + COUNT(*) FROM dbo.vacancies WHERE company_id = :id;
     IF OBJECT_ID(N'dbo.audit_logs', N'U') IS NOT NULL SELECT @n = @n + COUNT(*) FROM dbo.audit_logs WHERE company_id = :id;
     IF OBJECT_ID(N'dbo.manager_company_assignments', N'U') IS NOT NULL SELECT @n = @n + COUNT(*) FROM dbo.manager_company_assignments WHERE company_id = :id;
     SELECT @n AS total;`,
    { id }
  );
  if (Number(usage?.total) > 0) {
    throw new HttpError(409, COMPANY_IN_USE_MESSAGE);
  }

  try {
    await company.destroy();
  } catch (error) {
    if (isCompanyForeignKeyError(error)) {
      throw new HttpError(409, COMPANY_IN_USE_MESSAGE);
    }
    throw error;
  }
}
