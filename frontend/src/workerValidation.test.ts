import assert from "node:assert/strict";
import test from "node:test";

import type { WorkerProfile } from "./api";
import {
  canAssignNvvpInForm,
  canAssignSaleInForm,
  canShowNvvpFieldInForm,
  decodeWorkerAssigneeKey,
  deduplicateAssigneeGroups,
  emptyWorkerForm,
  encodeWorkerAssigneeKey,
  formatSelectedAssigneeLabel,
  fromWorkerProfile,
  hasWorkerFormFieldChanges,
  normalizeAssigneeOptions,
  toWorkerPayload,
  validateWorkerForm,
  type WorkerFormValues,
} from "./workerValidation";

const valid: WorkerFormValues = { ...emptyWorkerForm, fullName: "Nguyễn Văn A", dateOfBirth: "1995-05-20", phone: "0901234567", gender: "male" };
const today = new Date("2026-06-01T00:00:00Z");

test("valid minimal form has no errors", () => {
  assert.deepEqual(validateWorkerForm(valid, today), {});
});

test("required fields are reported", () => {
  const errors = validateWorkerForm(emptyWorkerForm, today);
  assert.deepEqual(Object.keys(errors).sort(), ["dateOfBirth", "fullName", "gender", "phone"]);
});

test("age, date, national id and bank account rules", () => {
  assert.ok(validateWorkerForm({ ...valid, dateOfBirth: "2015-01-01" }, today).dateOfBirth);
  // Exact 16-year birthday boundary relative to 2026-06-01
  assert.equal(validateWorkerForm({ ...valid, dateOfBirth: "2010-06-01" }, today).dateOfBirth, undefined);
  assert.equal(validateWorkerForm({ ...valid, dateOfBirth: "2010-05-31" }, today).dateOfBirth, undefined);
  assert.ok(validateWorkerForm({ ...valid, dateOfBirth: "2010-06-02" }, today).dateOfBirth);
  assert.ok(validateWorkerForm({ ...valid, dateOfBirth: "2010-12-31" }, today).dateOfBirth);
  assert.ok(validateWorkerForm({ ...valid, dateOfBirth: "1995-02-30" }, today).dateOfBirth);
  assert.ok(validateWorkerForm({ ...valid, nationalId: "12345" }, today).nationalId);
  assert.ok(validateWorkerForm({ ...valid, nationalId: "123456789012" }, today).nationalId === undefined);
  assert.ok(validateWorkerForm({ ...valid, bankAccountNumber: "12ab56" }, today).bankAccountNumber);
  assert.ok(validateWorkerForm({ ...valid, idIssueDate: "2020-13-01" }, today).idIssueDate);
});

test("canAssignSaleInForm allows only Admin and granted NVVP to select Sale phụ trách; canAssignNvvpInForm allows only Admin", () => {
  assert.equal(canAssignSaleInForm("admin"), true);
  assert.equal(canAssignSaleInForm("admin", false), true);
  assert.equal(canAssignSaleInForm("nvvp", true), true);
  assert.equal(canAssignSaleInForm("nvvp", false), false);
  assert.equal(canAssignSaleInForm("nvvp"), false);
  assert.equal(canAssignSaleInForm("sale"), false);
  assert.equal(canAssignSaleInForm("sale", true), false);
  assert.equal(canAssignSaleInForm("user"), false);

  assert.equal(canAssignNvvpInForm("admin"), true);
  assert.equal(canAssignNvvpInForm("nvvp"), false);
  assert.equal(canAssignNvvpInForm("sale"), false);
  assert.equal(canAssignNvvpInForm("user"), false);

  assert.equal(canShowNvvpFieldInForm("admin"), true);
  assert.equal(canShowNvvpFieldInForm("nvvp"), true);
  assert.equal(canShowNvvpFieldInForm("sale"), false);
  assert.equal(canShowNvvpFieldInForm("user"), false);
});

test("toWorkerPayload sends nvvpUserId ONLY for Admin and never for NVVP or Sale; dirty-check tracks nvvpUserId for Admin", () => {
  const adminPayload = toWorkerPayload(
    { ...valid, nvvpUserId: "nvvp-1" },
    canAssignSaleInForm("admin"),
    canAssignNvvpInForm("admin")
  );
  assert.equal(adminPayload.nvvpUserId, "nvvp-1");
  assert.equal(adminPayload.saleUserId, null);

  for (const [role, grant] of [["nvvp", true], ["nvvp", false], ["sale", false]] as const) {
    const payload = toWorkerPayload(
      { ...valid, nvvpUserId: "nvvp-1", saleUserId: "sale-1" },
      canAssignSaleInForm(role, grant),
      canAssignNvvpInForm(role)
    );
    assert.ok(!("nvvpUserId" in payload), `role ${role} must never send nvvpUserId`);
  }

  // Dirty check: changing nvvpUserId counts as a change for Admin, ignored for NVVP/Sale
  const changedNvvp = { ...valid, nvvpUserId: "nvvp-2" };
  assert.equal(hasWorkerFormFieldChanges(changedNvvp, valid, true, true), true);
  assert.equal(hasWorkerFormFieldChanges(changedNvvp, valid, true, false), false);
});

test("normalizeAssigneeOptions maps valid NVVP items cleanly, normalizes IDs, deduplicates, and ignores malformed entries", () => {
  assert.deepEqual(
    normalizeAssigneeOptions([
      { id: "55A244D9-FBD1-F111-BA13-EC5FDECD8E90", fullName: " 123 ", email: " 123@gmail.com " },
      { id: "7f139515-00d2-f111-ba13-ec5fdecd8e90", fullName: "nam", email: "nam@gmail.com" },
      { id: "f4b9e311-91e9-f111-ba1f-b0e3f30bd760", fullName: "Sáng NVVP", email: "cccd@gmail.com" },
      { id: "55a244d9-fbd1-f111-ba13-ec5fdecd8e90", fullName: "Duplicate", email: "dup@gmail.com" },
      null,
      { id: "", fullName: "Invalid", email: "bad@gmail.com" },
    ]),
    [
      { id: "55a244d9-fbd1-f111-ba13-ec5fdecd8e90", fullName: "123", email: "123@gmail.com" },
      { id: "7f139515-00d2-f111-ba13-ec5fdecd8e90", fullName: "nam", email: "nam@gmail.com" },
      { id: "f4b9e311-91e9-f111-ba1f-b0e3f30bd760", fullName: "Sáng NVVP", email: "cccd@gmail.com" },
    ]
  );
  assert.deepEqual(normalizeAssigneeOptions(undefined), []);
  assert.deepEqual(normalizeAssigneeOptions({ items: [] }), []);
});

test("role:id assignee key helpers enforce single owner, deduplicate across SALE/NVVP columns, and distinguish identical names", () => {
  assert.equal(encodeWorkerAssigneeKey({ saleUserId: "SALE-1", nvvpUserId: "" }), "sale:sale-1");
  assert.equal(encodeWorkerAssigneeKey({ saleUserId: "", nvvpUserId: "NVVP-1" }), "nvvp:nvvp-1");
  assert.equal(encodeWorkerAssigneeKey({ saleUserId: "", nvvpUserId: "" }), "");

  assert.deepEqual(decodeWorkerAssigneeKey("sale:SALE-1"), { saleUserId: "sale-1", nvvpUserId: "" });
  assert.deepEqual(decodeWorkerAssigneeKey("nvvp:NVVP-1"), { saleUserId: "", nvvpUserId: "nvvp-1" });
  assert.deepEqual(decodeWorkerAssigneeKey(""), { saleUserId: "", nvvpUserId: "" });

  // Same display name in both SALE and NVVP keeps distinct role:id entries, while exact duplicate IDs are removed
  const groups = deduplicateAssigneeGroups(
    [
      { id: "id-sale-1", fullName: "Sáng", email: "sale@example.test" },
      { id: "id-shared", fullName: "Shared", email: "shared@example.test" },
    ],
    [
      { id: "id-nvvp-1", fullName: "Sáng", email: "nvvp@example.test" },
      { id: "id-shared", fullName: "Shared", email: "shared@example.test" },
    ]
  );
  assert.deepEqual(groups.sales.map((s) => s.id), ["id-sale-1", "id-shared"]);
  assert.deepEqual(groups.nvvps.map((n) => n.id), ["id-nvvp-1"]);

  assert.equal(formatSelectedAssigneeLabel("", groups.sales, groups.nvvps), "-- Chưa phân công --");
  assert.equal(
    formatSelectedAssigneeLabel("sale:id-sale-1", groups.sales, groups.nvvps),
    "SALE · Sáng (sale@example.test)"
  );
  assert.equal(
    formatSelectedAssigneeLabel("nvvp:id-nvvp-1", groups.sales, groups.nvvps),
    "NVVP · Sáng (nvvp@example.test)"
  );
  assert.equal(formatSelectedAssigneeLabel("sale:id-sale-1", [], [], { loading: true }), "SALE · Đang tải...");
  assert.equal(formatSelectedAssigneeLabel("nvvp:id-nvvp-1", [], [], { loading: true }), "NVVP · Đang tải...");
  assert.equal(formatSelectedAssigneeLabel("sale:id-sale-1", [], [], { loading: false }), "SALE · id-sale-1");

  // Edit transitions for Admin: Sale -> NVVP, NVVP -> Sale, Unassign -> mutually exclusive payload fields
  const fromSaleToNvvp = toWorkerPayload({ ...valid, ...decodeWorkerAssigneeKey("nvvp:id-nvvp-1") }, true, true);
  assert.equal(fromSaleToNvvp.saleUserId, null);
  assert.equal(fromSaleToNvvp.nvvpUserId, "id-nvvp-1");

  const fromNvvpToSale = toWorkerPayload({ ...valid, ...decodeWorkerAssigneeKey("sale:id-sale-1") }, true, true);
  assert.equal(fromNvvpToSale.saleUserId, "id-sale-1");
  assert.equal(fromNvvpToSale.nvvpUserId, null);

  const unassignedPayload = toWorkerPayload({ ...valid, ...decodeWorkerAssigneeKey("") }, true, true);
  assert.equal(unassignedPayload.saleUserId, null);
  assert.equal(unassignedPayload.nvvpUserId, null);

  // Case-insensitive UUID comparison does not mark form dirty
  assert.equal(
    hasWorkerFormFieldChanges({ ...valid, saleUserId: "id-sale-1" }, { ...valid, saleUserId: "ID-SALE-1" }, true, true),
    false
  );
});

test("payload excludes removed fields, sends saleUserId for Admin/granted NVVP, and omits saleUserId for Sale or ungranted NVVP", () => {
  for (const [role, grant] of [["admin", false], ["nvvp", true]] as const) {
    const payload = toWorkerPayload(
      { ...valid, fullName: "  A  ", saleUserId: "sale-b-id" },
      canAssignSaleInForm(role, grant)
    );
    assert.equal(payload.fullName, "A");
    assert.equal(payload.note, null);
    assert.equal(payload.saleUserId, "sale-b-id");
    assert.ok(!("centerName" in payload));
    assert.ok(!("insuranceNumber" in payload));
    assert.ok(!("insuranceNote" in payload));
  }

  // Sale and ungranted NVVP never send saleUserId in payload
  for (const [role, grant] of [["sale", false], ["nvvp", false]] as const) {
    const omittedPayload = toWorkerPayload(
      { ...valid, fullName: "  A  ", saleUserId: "sale-b-id" },
      canAssignSaleInForm(role, grant)
    );
    assert.ok(!("saleUserId" in omittedPayload));
    assert.equal(omittedPayload.saleUserId, undefined);
  }

  assert.equal(toWorkerPayload({ ...valid, saleUserId: "" }, true).saleUserId, null);
  assert.ok(!("saleUserId" in toWorkerPayload({ ...valid, saleUserId: "x" }, false)));
});

test("fromWorkerProfile + toWorkerPayload allows Admin/NVVP to preserve or change saleUserId, while Sale omits saleUserId so Backend preserves it", () => {
  const existingProfile: WorkerProfile = {
    id: "w-100",
    fullName: "Trần Thị B",
    dateOfBirth: "1994-08-12",
    phone: "0912345678",
    gender: "female",
    saleUserId: "sale-assigned-123",
    companyId: "comp-1",
    centerName: "Trung tâm cũ",
    insuranceNumber: "BH123",
    insuranceNote: "Ghi chú BH cũ",
    nationalId: "001094012345",
    idIssueDate: "2021-01-10",
    idIssuePlace: "Cục CS QLHC",
    permanentAddress: "Bắc Ninh",
    bankName: "Vietcombank",
    bankAccountNumber: "0123456789",
    note: "Ghi chú hồ sơ",
    createdBy: "sale-creator-999",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
  };

  const formValues = fromWorkerProfile(existingProfile);
  assert.equal(formValues.saleUserId, "sale-assigned-123");
  assert.ok(!("centerName" in formValues));
  assert.ok(!("insuranceNumber" in formValues));
  assert.ok(!("insuranceNote" in formValues));

  // Admin and granted NVVP preserve saleUserId when editing another field, and can change it to another Sale
  const editedValues: WorkerFormValues = { ...formValues, phone: "0988888888" };
  for (const [role, grant] of [["admin", false], ["nvvp", true]] as const) {
    const payload = toWorkerPayload(editedValues, canAssignSaleInForm(role, grant));
    assert.equal(payload.saleUserId, "sale-assigned-123");
    assert.equal(payload.phone, "0988888888");
    assert.ok(!("centerName" in payload));
    assert.ok(!("insuranceNumber" in payload));
    assert.ok(!("insuranceNote" in payload));

    const reassignedPayload = toWorkerPayload({ ...editedValues, saleUserId: "sale-new-456" }, canAssignSaleInForm(role, grant));
    assert.equal(reassignedPayload.saleUserId, "sale-new-456");
  }

  // Sale editing their own profile omits saleUserId so Backend never overwrites or loses sale_user_id
  const saleEditPayload = toWorkerPayload(editedValues, canAssignSaleInForm("sale"));
  assert.ok(!("saleUserId" in saleEditPayload));
  assert.equal(saleEditPayload.saleUserId, undefined);
  assert.equal(saleEditPayload.phone, "0988888888");
});
