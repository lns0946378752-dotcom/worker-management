import bcrypt from "bcryptjs";

import { HttpError } from "../utils/http-error.js";
import { signAccessToken } from "../utils/access-token.js";
import { decideLogin, loginMessages, newRegistrationDefaults, type AccountStatus } from "./access-policy.js";

export type PublicUser = {
  id: string;
  fullName: string;
  email: string;
  role: string;
  status: AccountStatus;
  hasWorkerListGrant: boolean;
};

export function toPublicUser(user: {
  id: string;
  fullName: string;
  email: string;
  role: string;
  status: AccountStatus;
  hasWorkerListGrant?: boolean;
}): PublicUser {
  return {
    id: user.id,
    fullName: user.fullName,
    email: user.email,
    role: user.role,
    status: user.status,
    hasWorkerListGrant: user.role === "nvvp" && user.status === "approved" ? Boolean(user.hasWorkerListGrant) : false,
  };
}

export type AccountStore = {
  findLoginRecord(email: string): Promise<{
    id: string;
    fullName: string;
    email: string;
    passwordHash: string;
    role: string;
    status: AccountStatus;
    deletedAt: Date | null;
    hasWorkerListGrant?: boolean;
  } | null>;
  emailExists(email: string): Promise<boolean>;
  createPendingAccount(input: { fullName: string; email: string; passwordHash: string }): Promise<string>;
};

let dummyHash: Promise<string> | undefined;

export function createAuthService(store: AccountStore) {
  return {
    /** Role and status are fixed here; whatever the client sends is ignored. */
    async registerUser(input: { fullName: string; email: string; password: string }) {
      const email = input.email.trim().toLowerCase();
      if (await store.emailExists(email)) {
        throw new HttpError(409, "Email này đã được đăng ký.");
      }

      const defaults = newRegistrationDefaults();
      const id = await store.createPendingAccount({
        fullName: input.fullName.trim(),
        email,
        passwordHash: await bcrypt.hash(input.password, 12),
      });

      return {
        user: toPublicUser({ id, fullName: input.fullName.trim(), email, role: defaults.role, status: defaults.status }),
        message: "Đăng ký thành công. Tài khoản đang chờ Admin duyệt.",
      };
    },

    async loginUser(input: { email: string; password: string }) {
      const record = await store.findLoginRecord(input.email.trim().toLowerCase());
      dummyHash ??= bcrypt.hash("unknown-account-placeholder", 12);
      const passwordMatches = await bcrypt.compare(input.password, record?.passwordHash ?? (await dummyHash));

      const decision = decideLogin(record, record !== null && passwordMatches);
      if (decision.outcome === "invalid") {
        throw new HttpError(401, loginMessages.invalid);
      }
      if (decision.outcome !== "ok" || !record) {
        throw new HttpError(403, loginMessages[decision.outcome as Exclude<typeof decision.outcome, "ok">]);
      }

      return {
        user: toPublicUser(record),
        token: signAccessToken({ id: record.id, email: record.email }),
      };
    },
  };
}
