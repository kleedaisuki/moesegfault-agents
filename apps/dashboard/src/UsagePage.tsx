import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw, ArrowUpRight } from "lucide-react";
import {
  request,
  dollars,
  microDollars,
  usageTotals,
  type Usage,
  type Account,
} from "./api";
import { Button, Dither, ErrorNotice, LinkButton } from "./ui";
export function UsagePage({ account }: { account: Account }) {
  const { t } = useTranslation();
  const usage = useQuery({
    queryKey: ["usage"],
    queryFn: () => request<Usage>("/v1/usage"),
  });
  const totals = usageTotals(usage.data);
  const credit = usage.data
    ? microDollars(usage.data.wallet.available_microusd)
    : dollars(
        account.credit_microusd === undefined
          ? undefined
          : account.credit_microusd / 1_000_000,
      );
  return (
    <>
      {new URLSearchParams(window.location.search).get("billing_refresh") ===
        "failed" && (
        <div className="moe-notice" data-tone="danger" role="alert">
          <p>
            {t(
              "Your subscription could not be refreshed. Existing access has not been removed.",
            )}
          </p>
          <a href="/billing/return">{t("Retry subscription refresh")}</a>
        </div>
      )}
      <header className="page-head">
        <h1>{t("Usage & plan")}</h1>
        <Button onClick={() => usage.refetch()} disabled={usage.isFetching}>
          <RefreshCw size={16} />
          {t("Refresh")}
        </Button>
      </header>
      <ErrorNotice error={usage.error} />
      {account.billing_mode === "test" && (
        <div className="moe-notice" data-tone="warning" role="status">
          {t("Test credits · No real charges")}
        </div>
      )}
      <div className="usage-layout">
        <section
          className="plan"
          data-moe-surface="brand"
          aria-labelledby="plan-name"
        >
          <Dither vertical className="plan-dither" />
          <h2 id="plan-name">{t(account.plan)}</h2>
          <dl>
            <div>
              <dt>
                {account.billing_mode === "test"
                  ? t("Test credit")
                  : t("Available credit")}
              </dt>
              <dd className="plan-credit">{credit}</dd>
            </div>
            {usage.data && (
              <div>
                <dt>{t("Reserved")}</dt>
                <dd>{microDollars(usage.data.wallet.reserved_microusd)}</dd>
              </div>
            )}
            <div>
              <dt>{t("Agents")}</dt>
              <dd>{account.limits?.agents ?? "—"}</dd>
            </div>
            <div>
              <dt>{t("Concurrent sessions")}</dt>
              <dd>{account.limits?.concurrent_sessions ?? "—"}</dd>
            </div>
          </dl>
          {account.subscription_url && (
            <LinkButton variant="primary" href={account.subscription_url}>
              {t("Manage subscription")}
              <ArrowUpRight className="moe-icon--arrow-up-right" size={16} />
            </LinkButton>
          )}
        </section>
        <div className="usage-meters">
          <div className="moe-grid metric-grid" data-ruled>
            {[
              ["Total usage", totals?.total?.toString()],
              ["Model API", totals?.model?.toString()],
              ["Compute", totals?.container?.toString()],
              ["Storage", totals?.storage?.toString()],
            ].map(([label, value]) => (
              <section className="moe-stat" key={label}>
                <span className="moe-stat__label">{t(label as string)}</span>
                <strong className="moe-stat__value mono">
                  {microDollars(value as string | undefined)}
                </strong>
              </section>
            ))}
          </div>
          {usage.data && (
            <details className="resource-details moe-panel">
              <summary className="moe-panel__header">{t("Resources")}</summary>
              <table className="moe-table">
                <thead>
                  <tr>
                    <th>{t("Resource")}</th>
                    <th data-numeric>{t("Recorded usage")}</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.data.by_resource.map((row) => (
                    <tr key={row.resource}>
                      <td>{t(`resource.${row.resource}`)}</td>
                      <td data-numeric>{microDollars(row.cost_microusd)}</td>
                    </tr>
                  ))}
                </tbody>
                <caption>
                  {t("Recorded usage includes pending settlement.")}
                </caption>
              </table>
            </details>
          )}
        </div>
      </div>
    </>
  );
}
