import axios from "axios";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { AdminPanel, type AdminView, type DashboardDestination, type DashboardNavigateOptions } from "./AdminPanel";
import { WorkerForm } from "./WorkerForm";
import {
  api,
  fetchCurrentAccount,
  getErrorMessage,
  getErrorStatus,
  setAccessToken,
  type Account,
  type Company,
  type PageResult,
} from "./api";
import {
  COMPANY_FIELD_LIMITS,
  canSubmitCompanyForm,
  emptyCompanyForm,
  formatCompanyOptionalField,
  fromCompany,
  hasCompanyFormChanges,
  resolveCompaniesListStatus,
  shouldApplyCompanySearch,
  shouldLeaveForm,
  toCompanyPayload,
  validateCompanyForm,
  type CompanyFormErrors,
  type CompanyFormValues,
} from "./formNavigation";
import {
  formatRoleLabel,
  getTokenStorage,
  GRANT_POLL_INTERVAL_MS,
  readToken,
  resolvePostWorkerNewView,
  resolveRevokedGrantNavigation,
  resolveView,
  restoreSession,
  shouldPollGlobalListGrant,
  startGlobalGrantPolling,
  viewToHash,
} from "./session";
import { describeDataLoadError } from "./workerListState";

type View = "home" | "worker-new" | "companies" | AdminView;

function App() {
  const [adminRoute, setAdminRoute] = useState(() => window.location.pathname === "/admin");
  const [account, setAccount] = useState<Account | null>(null);
  const [view, setView] = useState<View>("home");
  const [workersFilterPreset, setWorkersFilterPreset] = useState<{ createdDate: string; seq: number }>({
    createdDate: "",
    seq: 0,
  });
  const [authMode, setAuthMode] = useState<"login" | "register">("login");
  const [authForm, setAuthForm] = useState({ fullName: "", email: "", password: "" });
  const [companies, setCompanies] = useState<Company[]>([]);
  const [companiesLoading, setCompaniesLoading] = useState(false);
  const [companiesError, setCompaniesError] = useState("");
  const [companySearchInput, setCompanySearchInput] = useState("");
  const [companySearch, setCompanySearch] = useState("");
  const [companiesReloadTick, setCompaniesReloadTick] = useState(0);
  const [companyForm, setCompanyForm] = useState<CompanyFormValues>(emptyCompanyForm);
  const [initialCompanyForm, setInitialCompanyForm] = useState<CompanyFormValues>(emptyCompanyForm);
  const [companyFormErrors, setCompanyFormErrors] = useState<CompanyFormErrors>({});
  const [editingCompanyId, setEditingCompanyId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [restoring, setRestoring] = useState(() => readToken(getTokenStorage().storage) !== null);
  const [restoreFailed, setRestoreFailed] = useState(false);
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const accountRef = useRef<Account | null>(null);
  const viewRef = useRef<View>("home");
  const companiesRequestSeqRef = useRef(0);
  const companiesAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    accountRef.current = account;
  }, [account]);

  useEffect(() => {
    viewRef.current = view;
  }, [view]);

  const handleDashboardNavigate = useCallback(
    (destination: DashboardDestination, options?: DashboardNavigateOptions) => {
      if (destination === "workers") {
        setWorkersFilterPreset((prev) => ({ createdDate: options?.createdDate ?? "", seq: prev.seq + 1 }));
      } else {
        setWorkersFilterPreset((prev) => (prev.createdDate ? { ...prev, createdDate: "" } : prev));
      }
      setView(destination);
    },
    []
  );

  const handleClearWorkersCreatedDate = useCallback(() => {
    setWorkersFilterPreset((prev) => (prev.createdDate ? { ...prev, createdDate: "" } : prev));
  }, []);

  const notify = useCallback((kind: "error" | "success", message: string) => {
    if (kind === "error") {
      setError(message);
      setNotice("");
    } else {
      setNotice(message);
      setError("");
    }
  }, []);

  // Restore the session after a reload: the stored token is verified by the server, which also supplies the current role.
  useEffect(() => {
    if (readToken(getTokenStorage().storage) === null) {
      setRestoring(false);
      return;
    }
    let cancelled = false;
    setRestoring(true);
    setRestoreFailed(false);
    void restoreSession({ storage: getTokenStorage().storage, fetchMe: fetchCurrentAccount, statusOf: getErrorStatus }).then((result) => {
      if (cancelled) return;
      if (result.status === "authenticated") {
        setAccessToken(result.token);
        setAccount(result.account);
        setView(resolveView(window.location.hash, result.account.role, Boolean(result.account.hasWorkerListGrant)));
        if (window.location.pathname === "/admin" && result.account.role === "admin") {
          window.history.replaceState({}, "", "/" + window.location.hash);
          setAdminRoute(false);
        }
      } else if (result.status === "anonymous") {
        setAccessToken(null);
        setNotice(result.reason === "expired" ? "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại." : "Tài khoản hiện không được phép truy cập. Vui lòng đăng nhập lại.");
      } else {
        setRestoreFailed(true);
      }
      setRestoring(false);
    });
    return () => {
      cancelled = true;
    };
  }, [restoreAttempt]);

  // Keep the current screen in the URL hash so F5 returns to it (only after the server confirmed the role).
  useEffect(() => {
    if (account) window.history.replaceState(null, "", window.location.pathname + viewToHash(view));
  }, [account, view]);

  // A token that stops being accepted mid-session ends the session; a 403 refreshes server permissions immediately.
  useEffect(() => {
    const id = api.interceptors.response.use(undefined, (failure: unknown) => {
      const sentToken = Boolean(api.defaults.headers.common.Authorization);
      const status = getErrorStatus(failure);
      if (sentToken && status === 401) {
        setAccessToken(null);
        setAccount(null);
        setView("home");
        setNotice("Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.");
      } else if (sentToken && status === 403) {
        const token = readToken(getTokenStorage().storage);
        if (token) {
          void fetchCurrentAccount(token).then(
            (fresh) => {
              const nav = resolveRevokedGrantNavigation(viewRef.current, accountRef.current, fresh);
              setAccount(fresh);
              setView(nav.nextView);
              if (nav.notice) {
                setError("");
                setNotice(nav.notice);
              }
            },
            (meError: unknown) => {
              const meStatus = getErrorStatus(meError);
              if (meStatus === 401 || meStatus === 403) {
                setAccessToken(null);
                setAccount(null);
                setView("home");
                setNotice("Tài khoản hiện không được phép truy cập. Vui lòng đăng nhập lại.");
              }
            }
          );
        }
      }
      return Promise.reject(failure);
    });
    return () => api.interceptors.response.eject(id);
  }, []);

  // Poll live permissions while NVVP is viewing Danh sách tổng (#workers-all) so revoking grant exits automatically without F5.
  useEffect(() => {
    if (!shouldPollGlobalListGrant(account, view)) return;
    const token = readToken(getTokenStorage().storage);
    if (!token) return;

    return startGlobalGrantPolling({
      intervalMs: GRANT_POLL_INTERVAL_MS,
      checkAccount: () => fetchCurrentAccount(token),
      statusOf: getErrorStatus,
      onFreshAccount: (fresh) => {
        const prev = accountRef.current;
        const nav = resolveRevokedGrantNavigation(viewRef.current, prev, fresh);
        const changedAccount =
          !prev ||
          prev.role !== fresh.role ||
          Boolean(prev.hasWorkerListGrant) !== Boolean(fresh.hasWorkerListGrant);
        if (changedAccount || nav.nextView !== viewRef.current) {
          setAccount(fresh);
          setView(nav.nextView);
          if (nav.notice) {
            setError("");
            setNotice(nav.notice);
          }
        }
      },
      onAuthFailure: (status) => {
        setAccessToken(null);
        setAccount(null);
        setView("home");
        setError("");
        setNotice(
          status === 401
            ? "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại."
            : "Tài khoản hiện không được phép truy cập. Vui lòng đăng nhập lại."
        );
      },
    });
  }, [account, view]);

  useEffect(() => {
    const syncRoute = () => setAdminRoute(window.location.pathname === "/admin");
    window.addEventListener("popstate", syncRoute);
    return () => window.removeEventListener("popstate", syncRoute);
  }, []);

  useEffect(() => {
    if (!error && !notice) return;
    const timeout = window.setTimeout(() => {
      setError("");
      setNotice("");
    }, 5000);
    return () => window.clearTimeout(timeout);
  }, [error, notice]);

  const loadCompanies = useCallback(async (searchTerm: string) => {
    companiesAbortRef.current?.abort();
    const controller = new AbortController();
    companiesAbortRef.current = controller;
    const seq = ++companiesRequestSeqRef.current;

    setCompaniesLoading(true);
    setCompaniesError("");

    const trimmedSearch = searchTerm.trim();
    try {
      const response = await api.get<PageResult<Company>>("/companies", {
        params: {
          page: 1,
          pageSize: 100,
          sort: "name:asc",
          ...(trimmedSearch ? { search: trimmedSearch } : {}),
        },
        signal: controller.signal,
      });
      if (seq !== companiesRequestSeqRef.current) return;
      setCompanies(response.data.items);
      setCompaniesError("");
    } catch (loadError: unknown) {
      if (axios.isCancel(loadError) || seq !== companiesRequestSeqRef.current) return;
      setCompanies([]);
      setCompaniesError(describeDataLoadError(loadError, "danh sách công ty"));
    } finally {
      if (seq === companiesRequestSeqRef.current) {
        setCompaniesLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!shouldApplyCompanySearch(companySearchInput, companySearch)) return;
    const timeout = window.setTimeout(() => {
      setCompanySearch(companySearchInput.trim());
    }, 250);
    return () => window.clearTimeout(timeout);
  }, [companySearchInput, companySearch]);

  useEffect(() => {
    if (account?.role !== "admin") {
      companiesAbortRef.current?.abort();
      companiesRequestSeqRef.current += 1;
      setCompanies([]);
      setCompaniesLoading(false);
      setCompaniesError("");
      return;
    }
    if (view !== "companies") {
      companiesAbortRef.current?.abort();
      return;
    }
    void loadCompanies(companySearch);
    return () => {
      companiesAbortRef.current?.abort();
    };
  }, [account, view, companySearch, companiesReloadTick, loadCompanies]);

  async function submitAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError("");
    const email = authForm.email.trim();
    const passwordBytes = new TextEncoder().encode(authForm.password).length;
    if (authMode === "register" && !authForm.fullName.trim()) {
      setError("Vui lòng nhập họ và tên.");
      return;
    }
    if (authMode === "register" && authForm.fullName.trim().length > 120) {
      setError("Họ và tên không được vượt quá 120 ký tự.");
      return;
    }
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      setError("Vui lòng nhập địa chỉ email hợp lệ.");
      return;
    }
    if (authMode === "register" && authForm.password.length < 8) {
      setError("Mật khẩu phải có ít nhất 8 ký tự.");
      return;
    }
    if (!authForm.password || passwordBytes > 72) {
      setError(passwordBytes > 72 ? "Mật khẩu không được vượt quá 72 byte." : "Vui lòng nhập mật khẩu.");
      return;
    }

    setBusy(true);
    try {
      const endpoint = authMode === "login" ? "/auth/login" : "/auth/register";
      const response = await api.post<{ user: Account; token?: string; message?: string }>(endpoint, {
        ...authForm,
        fullName: authForm.fullName.trim(),
        email,
      });
      if (!response.data.token) {
        setAuthForm({ fullName: "", email: "", password: "" });
        setAuthMode("login");
        setNotice(response.data.message ?? "Đăng ký thành công. Tài khoản đang chờ Admin duyệt.");
        return;
      }
      if (adminRoute && response.data.user.role !== "admin") {
        setAccessToken(null);
        setError("Tài khoản này không có quyền quản trị viên.");
        return;
      }
      const persisted = setAccessToken(response.data.token);
      setAccount(response.data.user);
      setView(resolveView(window.location.hash, response.data.user.role, Boolean(response.data.user.hasWorkerListGrant)));
      if (adminRoute) {
        window.history.replaceState({}, "", "/");
        setAdminRoute(false);
      }
      setNotice(
        persisted
          ? `Xin chào ${response.data.user.fullName}.`
          : "Đăng nhập thành công, nhưng trình duyệt không cho lưu phiên (đang chặn dữ liệu trang web). Tải lại trang sẽ phải đăng nhập lại."
      );
      setAuthForm({ fullName: "", email: "", password: "" });
    } catch (authError) {
      setError(getErrorMessage(authError));
    } finally {
      setBusy(false);
    }
  }

  function resetCompanyFormState() {
    setEditingCompanyId(null);
    setCompanyForm(emptyCompanyForm);
    setInitialCompanyForm(emptyCompanyForm);
    setCompanyFormErrors({});
  }

  const companyHasChanges = hasCompanyFormChanges(companyForm, initialCompanyForm);
  const canSubmitCompany = canSubmitCompanyForm({
    isEditing: Boolean(editingCompanyId),
    busy,
    hasUnsavedChanges: companyHasChanges,
  });

  function navigateToView(nextView: View, options?: { resetWorkersFilter?: boolean }) {
    if (nextView === view) {
      if (options?.resetWorkersFilter) {
        setWorkersFilterPreset((prev) => ({ createdDate: "", seq: prev.seq + 1 }));
      }
      return;
    }
    if (view === "companies" && !shouldLeaveForm(companyHasChanges)) return;
    if (view === "companies") {
      resetCompanyFormState();
    }
    if (options?.resetWorkersFilter) {
      setWorkersFilterPreset((prev) => ({ createdDate: "", seq: prev.seq + 1 }));
    }
    setView(nextView);
  }

  function signOut() {
    if (view === "companies" && !shouldLeaveForm(companyHasChanges)) return;
    companiesAbortRef.current?.abort();
    companiesRequestSeqRef.current += 1;
    resetCompanyFormState();
    setCompanySearchInput("");
    setCompanySearch("");
    setCompanies([]);
    setCompaniesError("");
    setCompaniesLoading(false);
    setAccessToken(null);
    setAccount(null);
    setNotice("Bạn đã đăng xuất.");
    setView("home");
    if (adminRoute) {
      window.history.replaceState({}, "", "/");
      setAdminRoute(false);
    }
  }

  function updateCompanyField(field: keyof CompanyFormValues, value: string) {
    setCompanyForm((prev) => ({ ...prev, [field]: value }));
    setCompanyFormErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }

  async function submitCompany(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (editingCompanyId && !companyHasChanges) return;
    const validationErrors = validateCompanyForm(companyForm);
    if (Object.keys(validationErrors).length > 0) {
      setCompanyFormErrors(validationErrors);
      const firstError = Object.values(validationErrors)[0];
      if (firstError) setError(firstError);
      return;
    }
    setCompanyFormErrors({});
    setBusy(true);
    setError("");
    const wasEditing = Boolean(editingCompanyId);
    const payload = toCompanyPayload(companyForm);
    try {
      if (editingCompanyId) {
        await api.put(`/companies/${editingCompanyId}`, payload);
      } else {
        await api.post("/companies", payload);
      }
      resetCompanyFormState();
      await loadCompanies(companySearch);
      setNotice(wasEditing ? "Đã cập nhật công ty." : "Đã thêm công ty.");
    } catch (submitError) {
      setError(getErrorMessage(submitError));
    } finally {
      setBusy(false);
    }
  }

  function editCompany(company: Company) {
    if (busy) return;
    if (editingCompanyId !== company.id && !shouldLeaveForm(companyHasChanges)) return;
    const loaded = fromCompany(company);
    setEditingCompanyId(company.id);
    setCompanyForm(loaded);
    setInitialCompanyForm(loaded);
    setCompanyFormErrors({});
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function cancelCompanyForm() {
    if (!shouldLeaveForm(companyHasChanges)) return;
    resetCompanyFormState();
  }

  async function deleteCompany(company: Company) {
    if (!window.confirm(`Xóa công ty "${company.name}"? Chỉ xóa được công ty chưa gắn với hồ sơ công nhân.`)) return;

    setBusy(true);
    setError("");
    try {
      await api.delete(`/companies/${company.id}`);
      if (editingCompanyId === company.id) {
        resetCompanyFormState();
      }
      await loadCompanies(companySearch);
      setNotice("Đã xóa công ty.");
    } catch (deleteError) {
      setError(getErrorMessage(deleteError));
    } finally {
      setBusy(false);
    }
  }

  const canManage = account?.role === "admin";
  const hasNvvpGrant = account?.role === "nvvp" && Boolean(account.hasWorkerListGrant);
  const canCreateWorker = canManage || account?.role === "sale" || account?.role === "nvvp";
  const canViewWorkers = canManage || account?.role === "sale" || account?.role === "nvvp";
  const canViewAllWorkers = hasNvvpGrant;
  const canEditWorkers = canManage || account?.role === "sale" || account?.role === "nvvp";
  const canDeleteWorkers = canManage;

  if (restoring) {
    return (
      <main className="admin-login-page">
        <section className="admin-login-card" role="status" aria-live="polite">
          <p>Đang khôi phục phiên đăng nhập...</p>
        </section>
      </main>
    );
  }

  if (restoreFailed) {
    return (
      <main className="admin-login-page">
        <section className="admin-login-card" role="alert">
          <p>Không thể xác minh phiên đăng nhập vì máy chủ chưa phản hồi. Phiên của bạn chưa bị đăng xuất.</p>
          <button className="button button-primary" onClick={() => setRestoreAttempt(restoreAttempt + 1)}>Thử lại</button>
          <button
            className="button button-quiet"
            onClick={() => {
              setAccessToken(null);
              setRestoreFailed(false);
            }}
          >
            Đăng xuất
          </button>
        </section>
      </main>
    );
  }

  if (adminRoute && !canManage) {
    return (
      <main className="admin-login-page">
        <section className="admin-login-card">
          <a className="brand" href="/">
            <span className="brand-mark">WM</span>
            <span><strong>Worker Management</strong><small>Khu vực quản trị</small></span>
          </a>
          <h1>Đăng nhập quản trị</h1>
          <p>Trang dành riêng cho tài khoản Admin.</p>
          <form className="admin-login-form" noValidate onSubmit={submitAuth}>
            <label>Email<input aria-label="Email Admin" autoComplete="username" type="email" placeholder="Email quản trị" value={authForm.email} onChange={(event) => setAuthForm({ ...authForm, email: event.target.value })} /></label>
            <label>Mật khẩu<input aria-label="Mật khẩu Admin" autoComplete="current-password" type="password" placeholder="Mật khẩu" value={authForm.password} onChange={(event) => setAuthForm({ ...authForm, password: event.target.value })} /></label>
            <button className="button button-primary" disabled={busy}>{busy ? "Đang đăng nhập..." : "Đăng nhập Admin"}</button>
          </form>
          <a className="text-button admin-back-link" href="/">← Quay lại trang chủ</a>
        </section>
        {(error || notice) && (
          <div className={error ? "toast toast-error" : "toast toast-success"} role="alert">
            <span>{error || notice}</span>
            <button aria-label="Đóng thông báo" onClick={() => { setError(""); setNotice(""); }}>×</button>
          </div>
        )}
      </main>
    );
  }

  return (
    <main className={account ? "app-shell" : "app-shell app-shell-guest"}>
      <header className="topbar">
        <a
          className="brand"
          href="#"
          onClick={(event) => {
            event.preventDefault();
            navigateToView("home");
          }}
        >
          <span className="brand-mark">WM</span>
          <span>
            <strong>Worker Management</strong>
            <small>Quản lý công nhân KJ Tech</small>
          </span>
        </a>
        <div className="account-bar">
          {account ? (
            <>
              <span>{account.fullName} · {formatRoleLabel(account.role)}</span>
              <button className="button button-quiet" onClick={signOut}>Đăng xuất</button>
            </>
          ) : (
            <form className="auth-form" noValidate onSubmit={submitAuth}>
              {authMode === "register" && (
                <input
                  aria-label="Họ và tên"
                  placeholder="Họ và tên"
                  maxLength={120}
                  value={authForm.fullName}
                  onChange={(event) => setAuthForm({ ...authForm, fullName: event.target.value })}
                />
              )}
              <input
                aria-label="Email"
                autoComplete="email"
                maxLength={254}
                placeholder="Email"
                type="email"
                value={authForm.email}
                onChange={(event) => setAuthForm({ ...authForm, email: event.target.value })}
              />
              <input
                aria-label="Mật khẩu"
                autoComplete={authMode === "login" ? "current-password" : "new-password"}
                maxLength={72}
                placeholder="Mật khẩu"
                type="password"
                value={authForm.password}
                onChange={(event) => setAuthForm({ ...authForm, password: event.target.value })}
              />
              <button className="button button-primary" disabled={busy}>
                {authMode === "login" ? "Đăng nhập" : "Đăng ký"}
              </button>
              <button
                className="text-button"
                onClick={() => setAuthMode(authMode === "login" ? "register" : "login")}
                type="button"
              >
                {authMode === "login" ? "Tạo tài khoản" : "Đã có tài khoản?"}
              </button>
            </form>
          )}
        </div>
      </header>

      {account && (
        <nav className="tabs sidebar" aria-label="Menu chính">
          <p className="sidebar-label">MENU</p>
          {canCreateWorker && (
            <button className={view === "worker-new" ? "tab active" : "tab"} onClick={() => navigateToView("worker-new")}>
              <span aria-hidden="true">＋</span> Tạo hồ sơ công nhân
            </button>
          )}
          {canManage && (
            <button className={view === "dashboard" ? "tab active" : "tab"} onClick={() => navigateToView("dashboard")}>
              <span aria-hidden="true">▦</span> Tổng quan
            </button>
          )}
          {canViewWorkers && (
            <button
              className={view === "workers" ? "tab active" : "tab"}
              onClick={() => navigateToView("workers", { resetWorkersFilter: true })}
            >
              <span aria-hidden="true">☷</span> {account.role === "admin" ? "Danh sách công nhân" : "Danh sách cá nhân"}
            </button>
          )}
          {canViewAllWorkers && (
            <button className={view === "workers-all" ? "tab active" : "tab"} onClick={() => navigateToView("workers-all")}>
              <span aria-hidden="true">⊞</span> Danh sách tổng
            </button>
          )}
          {canManage && (
            <>
              <button className={view === "companies" ? "tab active" : "tab"} onClick={() => navigateToView("companies")}>
                <span aria-hidden="true">▤</span> Công ty
              </button>
              <button className={view === "accounts" ? "tab active" : "tab"} onClick={() => navigateToView("accounts")}>
                <span aria-hidden="true">☰</span> Quản lý tài khoản & phân quyền
              </button>
              <button className={view === "audit" ? "tab active" : "tab"} onClick={() => navigateToView("audit")}>
                <span aria-hidden="true">✎</span> Nhật ký hoạt động
              </button>
            </>
          )}
          {canManage && (
            <a
              className="tab sidebar-link"
              href={(api.defaults.baseURL ?? "http://localhost:4000/api").replace(/\/api\/?$/, "/api-docs")}
              target="_blank"
              rel="noreferrer"
            >
              API tài liệu ↗
            </a>
          )}
        </nav>
      )}

      {(error || notice) && (
        <div className={error ? "toast toast-error" : "toast toast-success"} role={error ? "alert" : "status"}>
          {error || notice}
          <button aria-label="Đóng thông báo" onClick={() => { setError(""); setNotice(""); }}>×</button>
        </div>
      )}

      {view === "home" && (
        <section className="content">
          <div className="section-heading">
            <div>
              <h2>Hệ thống quản lý công nhân</h2>
              <p>
                {account
                  ? canCreateWorker
                    ? "Chọn “Tạo hồ sơ công nhân” ở menu để đăng ký hồ sơ mới."
                    : "Tài khoản của bạn chưa có chức năng nghiệp vụ nào hiển thị ở đây."
                  : "Đăng nhập bằng tài khoản đã được Admin duyệt để sử dụng hệ thống. Tài khoản đăng ký mới cần chờ Admin duyệt và cấp vai trò."}
              </p>
            </div>
          </div>
        </section>
      )}

      {account && canCreateWorker && view === "worker-new" && (
        <section className="content">
          <WorkerForm
            role={account.role}
            hasWorkerListGrant={hasNvvpGrant}
            currentUser={{ id: account.id, fullName: account.fullName, email: account.email }}
            notify={notify}
            onSaved={() => setView(resolvePostWorkerNewView(account.role, hasNvvpGrant))}
            onCancel={() => setView(resolvePostWorkerNewView(account.role, hasNvvpGrant))}
          />
        </section>
      )}

      {account &&
        ((canManage && (view === "dashboard" || view === "accounts" || view === "audit")) ||
          (canViewWorkers && view === "workers") ||
          (canViewAllWorkers && view === "workers-all")) && (
          <AdminPanel
            key={view === "workers" ? `workers-${workersFilterPreset.seq}` : view}
            view={view}
            currentUserId={account.id}
            currentUser={{ id: account.id, fullName: account.fullName, email: account.email }}
            role={account.role}
            hasWorkerListGrant={hasNvvpGrant}
            canEdit={canEditWorkers}
            canDelete={canDeleteWorkers}
            initialCreatedDate={view === "workers" ? workersFilterPreset.createdDate : ""}
            onClearCreatedDate={handleClearWorkersCreatedDate}
            onNavigate={handleDashboardNavigate}
            notify={notify}
          />
        )}
      {view === "companies" && canManage && (() => {
        const listStatus = resolveCompaniesListStatus({
          loading: companiesLoading,
          error: companiesError,
          itemsCount: companies.length,
          hasSearch: Boolean(companySearch),
        });
        return (
          <section className="content">
            <div className="section-heading">
              <div><h2>Danh sách công ty</h2><p>Công ty dùng để gắn với hồ sơ công nhân.</p></div>
            </div>
            <form className="inline-form" noValidate onSubmit={submitCompany}>
              <h3>{editingCompanyId ? "Cập nhật công ty" : "Thêm công ty"}</h3>
              <label className="field">
                <span>Tên công ty *</span>
                <input
                  required
                  maxLength={COMPANY_FIELD_LIMITS.name}
                  placeholder="Nhập tên công ty"
                  aria-invalid={Boolean(companyFormErrors.name)}
                  value={companyForm.name}
                  onChange={(event) => updateCompanyField("name", event.target.value)}
                />
                {companyFormErrors.name && <small className="field-error">{companyFormErrors.name}</small>}
              </label>
              <label className="field">
                <span>Khu vực / khu công nghiệp *</span>
                <input
                  required
                  maxLength={COMPANY_FIELD_LIMITS.district}
                  placeholder="VD: KCN VSIP, Bình Dương"
                  aria-invalid={Boolean(companyFormErrors.district)}
                  value={companyForm.district}
                  onChange={(event) => updateCompanyField("district", event.target.value)}
                />
                {companyFormErrors.district && <small className="field-error">{companyFormErrors.district}</small>}
              </label>
              <label className="field">
                <span>Địa chỉ</span>
                <input
                  maxLength={COMPANY_FIELD_LIMITS.address}
                  placeholder="Nhập địa chỉ công ty"
                  aria-invalid={Boolean(companyFormErrors.address)}
                  value={companyForm.address}
                  onChange={(event) => updateCompanyField("address", event.target.value)}
                />
                {companyFormErrors.address && <small className="field-error">{companyFormErrors.address}</small>}
              </label>
              <label className="field">
                <span>Nhân sự liên hệ</span>
                <input
                  maxLength={COMPANY_FIELD_LIMITS.contactName}
                  placeholder="Tên người phụ trách"
                  aria-invalid={Boolean(companyFormErrors.contactName)}
                  value={companyForm.contactName}
                  onChange={(event) => updateCompanyField("contactName", event.target.value)}
                />
                {companyFormErrors.contactName && <small className="field-error">{companyFormErrors.contactName}</small>}
              </label>
              <label className="field">
                <span>Số điện thoại liên hệ</span>
                <input
                  maxLength={COMPANY_FIELD_LIMITS.contactPhone}
                  placeholder="VD: 0901234567"
                  aria-invalid={Boolean(companyFormErrors.contactPhone)}
                  value={companyForm.contactPhone}
                  onChange={(event) => updateCompanyField("contactPhone", event.target.value)}
                />
                {companyFormErrors.contactPhone && <small className="field-error">{companyFormErrors.contactPhone}</small>}
              </label>
              <div className="inline-form-actions">
                <button className="button button-primary" disabled={!canSubmitCompany}>
                  {editingCompanyId ? "Cập nhật công ty" : "Lưu công ty"}
                </button>
                <button
                  className="button button-quiet"
                  type="button"
                  disabled={busy}
                  onClick={cancelCompanyForm}
                >
                  {editingCompanyId ? "Hủy sửa" : "Hủy"}
                </button>
              </div>
            </form>

            <div className="filter-bar company-filter-bar" role="search">
              <input
                type="search"
                aria-label="Tìm công ty"
                maxLength={120}
                placeholder="Tìm theo tên công ty, khu vực hoặc nhân sự liên hệ..."
                value={companySearchInput}
                onChange={(event) => setCompanySearchInput(event.target.value)}
              />
              {companySearchInput && (
                <button
                  className="button button-quiet"
                  type="button"
                  onClick={() => {
                    setCompanySearchInput("");
                    setCompanySearch("");
                  }}
                >
                  Xóa tìm kiếm
                </button>
              )}
            </div>

            {listStatus.kind === "loading" && (
              <div className="empty-state" role="status" aria-live="polite">
                {listStatus.message}
              </div>
            )}

            {listStatus.kind === "error" && (
              <div className="empty-state companies-error-state" role="alert">
                <p>{listStatus.message}</p>
                <button
                  className="button button-quiet"
                  type="button"
                  onClick={() => setCompaniesReloadTick((tick) => tick + 1)}
                >
                  Tải lại
                </button>
              </div>
            )}

            {listStatus.kind === "empty" && (
              <div className="empty-state" role="status">
                {listStatus.message}
              </div>
            )}

            {listStatus.kind === "rows" && (
              <div className="company-grid">
                {companies.map((company) => (
                  <article className="company-card" key={company.id}>
                    <span className="company-monogram">{company.name.slice(0, 1).toUpperCase()}</span>
                    <div className="company-card-content">
                      <h3>{company.name}</h3>
                      <dl className="company-card-meta">
                        <div>
                          <dt>Khu vực:</dt>
                          <dd>{company.district}</dd>
                        </div>
                        <div>
                          <dt>Địa chỉ:</dt>
                          <dd>{formatCompanyOptionalField(company.address)}</dd>
                        </div>
                        <div>
                          <dt>Nhân sự liên hệ:</dt>
                          <dd>{formatCompanyOptionalField(company.contactName)}</dd>
                        </div>
                        <div>
                          <dt>Số điện thoại:</dt>
                          <dd>{formatCompanyOptionalField(company.contactPhone)}</dd>
                        </div>
                      </dl>
                      <div className="admin-actions">
                        <button
                          className="button button-quiet"
                          type="button"
                          disabled={busy}
                          onClick={() => editCompany(company)}
                        >
                          Sửa
                        </button>
                        <button
                          className="button button-danger"
                          type="button"
                          disabled={busy}
                          onClick={() => void deleteCompany(company)}
                        >
                          Xóa
                        </button>
                      </div>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
        );
      })()}

      <footer>Worker Management · Đồ án cuối khóa · Backend sử dụng Sequelize ORM</footer>
    </main>
  );
}

export default App;
