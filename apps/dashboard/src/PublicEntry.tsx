import { ArrowUpRight, ArrowRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Preferences } from "./Preferences";
import { Button, Dither, ErrorNotice, LinkButton, Loading } from "./ui";

export function Brand() {
  const { t } = useTranslation();
  return (
    <a
      href="/"
      className="brand moe-brand-mark"
      aria-label="moeSegFault agents"
    >
      <span className="moe-brand-mark__glyph" aria-hidden="true">
        <svg viewBox="0 0 64 64" fill="currentColor">
          <path d="M18 13h9v14.4L40.2 13H51L35.7 30.2 52 51H40.6L28.3 35.3 27 36.7V51h-9V13Z" />
          <path
            className="moe-brand-mark__spark"
            d="m49.5 7 1.8 4.7L56 13.5l-4.7 1.8L49.5 20l-1.8-4.7-4.7-1.8 4.7-1.8L49.5 7Z"
          />
        </svg>
      </span>
      <span className="moe-brand-mark__title">moeSegFault</span>
      <span className="brand-product">{t("agents")}</span>
    </a>
  );
}

export function PublicEntry({
  pending,
  expired,
  error,
  retry,
  page,
}: {
  pending: boolean;
  expired: boolean;
  error?: unknown;
  retry: () => void;
  page: string;
}) {
  const { t } = useTranslation();
  const login = `/auth/login?return_to=/${page === "agents" ? "" : encodeURIComponent(`#${page}`)}`;
  return (
    <div className="public-shell">
      <a className="skip-link" href="#main-content">
        {t("Skip to content")}
      </a>
      <div className="public-copy">
        <header className="public-header">
          <Brand />
          <Preferences />
        </header>
        <main id="main-content" tabIndex={-1} className="public-main">
          {pending ? (
            <Loading label={t("Checking your session…")} />
          ) : error ? (
            <div className="public-intro">
              <h1>{t("Let’s reconnect.")}</h1>
              <ErrorNotice error={error} />
              <Button variant="primary" onClick={retry}>
                {t("Try again")}
                <ArrowRight className="moe-icon--arrow-right" size={16} />
              </Button>
            </div>
          ) : (
            <div className="public-intro">
              <h1>
                {t("Your agents.")}
                <br />
                <span>{t("Ready for real work.")}</span>
              </h1>
              <LinkButton
                variant="primary"
                className="public-sign-in"
                data-size="lg"
                href={login}
              >
                {t("Continue with moeSegFault")}
                <ArrowUpRight className="moe-icon--arrow-up-right" size={18} />
              </LinkButton>
              {expired && (
                <p className="session-ended" role="status">
                  {t("Your session has ended. Sign in to continue.")}
                </p>
              )}
            </div>
          )}
        </main>
        <footer className="public-footer">
          <a
            href="https://github.com/kleedaisuki/moesegfault-agents#readme"
            target="_blank"
            rel="noreferrer"
          >
            {t("Documentation")}
            <ArrowUpRight size={14} aria-hidden="true" />
          </a>
          <a
            href="https://github.com/kleedaisuki/moesegfault-agents/releases"
            target="_blank"
            rel="noreferrer"
          >
            {t("Download CLI")}
            <ArrowUpRight size={14} aria-hidden="true" />
          </a>
        </footer>
      </div>
      <div className="public-stage moe-blueprint" data-moe-surface="brand">
        <Dither className="public-dither" />
        <Dither vertical className="public-dither-top" />
        {!pending && !error && (
          <figure
            className="public-terminal"
            aria-label={t("Command line example")}
          >
            <figcaption className="mono">magents</figcaption>
            <pre>
              <code>
                <span className="prompt">$</span> magents auth login
                {"\n"}
                <span className="prompt">$</span> magents agents publish
                agent.toml{"\n"}
                <span className="prompt">$</span> magents run AGENT_ID{" \\\n"}
                {"    "}"{t("Pick up where we left off.")}"
                <span className="caret" aria-hidden="true" />
              </code>
            </pre>
          </figure>
        )}
      </div>
    </div>
  );
}
