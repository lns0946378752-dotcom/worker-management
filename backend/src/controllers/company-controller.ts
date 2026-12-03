import type { Request, Response } from "express";

import { createCompany, deleteCompany, listCompanies, updateCompany } from "../services/company-service.js";
import { HttpError } from "../utils/http-error.js";
import { uuidParam } from "../validators/schemas.js";

function companyIdParam(value: string | string[] | undefined): string {
  const parsed = uuidParam.safeParse(value);
  if (!parsed.success) {
    throw new HttpError(400, "Mã công ty trên đường dẫn không hợp lệ.");
  }
  return parsed.data.toLowerCase();
}

export async function list(request: Request, response: Response) {
  response.setHeader("Cache-Control", "private, no-store");
  response.json(await listCompanies(request.validatedQuery ?? request.query));
}

export async function create(request: Request, response: Response) {
  response.status(201).json({ company: await createCompany(request.body) });
}

export async function update(request: Request, response: Response) {
  response.json({
    company: await updateCompany(companyIdParam(request.params.id), request.body),
  });
}

export async function remove(request: Request, response: Response) {
  await deleteCompany(companyIdParam(request.params.id));
  response.status(204).end();
}
