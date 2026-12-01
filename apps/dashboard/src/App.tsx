import { useTranslation } from "react-i18next";
import "./i18n";
import { Preferences } from "./Preferences";
import { lazy, Suspense, useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bot,
  BookOpen,
  KeyRound,
  Layers3,
  FolderOpen,
  LogOut,
} from "lucide-react";
import {
  AUTHENTICATION_REQUIRED_EVENT,
  ApiError,
  request,
  json,
  setCsrfToken,
  type Account,
} from "./api";
import { ErrorNotice, IconButton, Loading } from "./ui";
import { Brand, PublicEntry } from "./PublicEntry";
const Agents = lazy(() =>
  import("./Agents").then((module) => ({ default: module.Agents })),
);
const Access = lazy(() =>
  import("./Access").then((module) => ({ default: module.Access })),
);
const UsagePage = lazy(() =>
  import("./UsagePage").then((module) => ({ default: module.UsagePage })),
);
const Skills = lazy(() =>
  import("./Skills").then((module) => ({ default: module.Skills })),
);
const Space = lazy(() =>
  import("./Space").then((module) => ({ default: module.Space })),
);
type Page = "agents" | "space" | "skills" | "access" | "usage";
function initialPage(): Page {
  const page = window.location.hash.slice(1);
  return page === "space" ||
    page === "skills" ||
    page === "access" ||
    page === "usage"
    ? page
    : "agents";
}
export function App() {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const [page, setPage] = useState<Page>(initialPage);
  const [expired, setExpired] = useState(false);
  useEffect(() => {
    function expireSession() {
      setExpired(true);
      setCsrfToken(undefined);
      void cache.cancelQueries();
      cache.setQueryData<Account | null>(["account"], null);
      cache.removeQueries({
        predicate: (query) => query.queryKey[0] !== "account",
      });
    }
    window.addEventListener(AUTHENTICATION_REQUIRED_EVENT, expireSession);
    return () =>
      window.removeEventListener(AUTHENTICATION_REQUIRED_EVENT, expireSession);
  }, [cache]);
  const account = useQuery<Account | null>({
    queryKey: ["account"],
    queryFn: async () => {
      const data = await request<Account>("/v1/account");
      setCsrfToken(data.csrf_token);
      return data;
    },
  });
  const logout = useMutation({
    mutationFn: () => request("/auth/logout", json("POST")),
    onSuccess: () => window.location.assign("/"),
  });
  const unauthorized =
    account.error instanceof ApiError && account.error.status === 401;
  useEffect(() => {
    if (!unauthorized) return;
    setCsrfToken(undefined);
    cache.setQueryData<Account | null>(["account"], null);
    void cache.cancelQueries({
      predicate: (query) => query.queryKey[0] !== "account",
    });
    cache.removeQueries({
      predicate: (query) => query.queryKey[0] !== "account",
    });
  }, [cache, unauthorized]);
  if (
    expired ||
    unauthorized ||
    account.isPending ||
    account.error ||
    !account.data
  )
    return (
      <PublicEntry
        pending={account.isPending && !expired}
        expired={expired && !unauthorized}
        error={unauthorized || expired ? undefined : account.error}
        retry={() => void account.refetch()}
        page={page}
      />
    );
  function navigate(nextPage: Page) {
    setPage(nextPage);
    window.history.replaceState(
      null,
      "",
      nextPage === "agents" ? "/" : `/#${nextPage}`,
    );
  }
  const pages = [
    ["agents", Bot, "Agents"],
    ["space", FolderOpen, "Space"],
    ["skills", BookOpen, "Skills"],
    ["access", KeyRound, "Access"],
    ["usage", Layers3, "Usage & plan"],
  ] as const;
  const loading = <Loading label={t("Loading…")} />;
  return (
    <div className="shell">
      <a className="skip-link" href="#main-content">
        {t("Skip to content")}
      </a>
      <aside className="sidebar">
        <Brand />
        <nav className="rail-nav" aria-label={t("Main navigation")}>
          {pages.map(([id, Icon, label]) => (
            <button
              key={id}
              className="nav-item"
              aria-current={page === id ? "page" : undefined}
              onClick={() => navigate(id)}
            >
              <Icon size={17} aria-hidden="true" />
              <span>{t(label)}</span>
            </button>
          ))}
        </nav>
        <Preferences />
        <div className="account">
          <span className="moe-avatar" aria-hidden="true">
            {(account.data?.name ?? "m").slice(0, 1)}
          </span>
          <span className="account-who">
            <strong>{account.data?.name ?? t("moeSegFault account")}</strong>
            <small className="mono">{t(account.data?.plan ?? "Account")}</small>
          </span>
          {account.data && (
            <IconButton label={t("Sign out")} onClick={() => logout.mutate()}>
              <LogOut size={16} />
            </IconButton>
          )}
        </div>
      </aside>
      <main id="main-content" tabIndex={-1}>
        <div className="page" key={page}>
          <Suspense fallback={loading}>
            {page === "agents" && <Agents />}
            {page === "skills" && <Skills />}
            {page === "space" && <Space />}
            {page === "access" && <Access />}
            {page === "usage" && <UsagePage account={account.data!} />}
          </Suspense>
          <ErrorNotice error={logout.error} />
        </div>
      </main>
    </div>
  );
}
