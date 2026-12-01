import { useTranslation } from "react-i18next";
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clover, Lock, Plus, Send, Trash2 } from "lucide-react";
import {
  request,
  json,
  formattedDate,
  type ApiKey,
  type ProviderKey,
} from "./api";
import {
  Button,
  Check,
  ErrorNotice,
  Field,
  IconButton,
  Input,
  Loading,
  Select,
} from "./ui";
export function Access() {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const keys = useQuery({
    queryKey: ["keys"],
    queryFn: () => request<{ data: ApiKey[] }>("/v1/api-keys"),
  });
  const providers = useQuery({
    queryKey: ["provider-keys"],
    queryFn: () => request<{ data: ProviderKey[] }>("/v1/provider-keys"),
  });
  const [name, setName] = useState("");
  const [secret, setSecret] = useState("");
  const [protocol, setProtocol] = useState<"openai" | "anthropic">("openai");
  const [baseUrl, setBaseUrl] = useState("");
  const [connectionName, setConnectionName] = useState("");
  const [providerKey, setProviderKey] = useState("");
  const [consent, setConsent] = useState(false);
  const [errorCode, setErrorCode] = useState("");
  const [requestId, setRequestId] = useState("");
  const create = useMutation({
    gcTime: 0,
    mutationFn: () =>
      request<{ key: string }>("/v1/api-keys", json("POST", { name })),
    onSuccess: (data) => {
      setSecret(data.key);
      setName("");
      cache.invalidateQueries({ queryKey: ["keys"] });
    },
  });
  const revoke = useMutation({
    mutationFn: (id: string) =>
      request(`/v1/api-keys/${encodeURIComponent(id)}`, json("DELETE")),
    onSuccess: () => cache.invalidateQueries({ queryKey: ["keys"] }),
  });
  const saveProvider = useMutation({
    gcTime: 0,
    mutationFn: () =>
      request(
        "/v1/provider-keys",
        json("POST", {
          protocol,
          base_url: baseUrl,
          api_key: providerKey,
          ...(connectionName.trim() ? { name: connectionName.trim() } : {}),
        }),
      ),
    onSuccess: () => {
      setProviderKey("");
      setBaseUrl("");
      setConnectionName("");
      cache.invalidateQueries({ queryKey: ["provider-keys"] });
    },
  });
  const removeProvider = useMutation({
    mutationFn: (id: string) =>
      request(`/v1/provider-keys/${encodeURIComponent(id)}`, json("DELETE")),
    onSuccess: () => cache.invalidateQueries({ queryKey: ["provider-keys"] }),
  });
  const diagnosticPayload = {
    consent: true,
    client: "adash",
    version: "0.3.0",
    platform: "browser",
    ...(errorCode ? { error_code: errorCode } : {}),
    ...(requestId ? { request_id: requestId } : {}),
  };
  const diagnostics = useMutation({
    mutationFn: () =>
      request("/v1/diagnostics", json("POST", diagnosticPayload)),
    onSuccess: () => {
      setConsent(false);
      setErrorCode("");
      setRequestId("");
    },
  });
  return (
    <>
      <header className="page-head">
        <h1>{t("Access")}</h1>
      </header>
      <div className="access-grid">
        <section className="moe-panel" aria-labelledby="access-keys">
          <header className="moe-panel__header">
            <h2 className="moe-panel__title" id="access-keys">
              {t("API keys")}
            </h2>
          </header>
          <div className="moe-panel__body">
            <form
              className="inline-form"
              onSubmit={(e) => {
                e.preventDefault();
                create.mutate();
              }}
            >
              <Input
                aria-label={t("New API key name")}
                placeholder={t("Key name")}
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                maxLength={100}
              />
              <Button type="submit" disabled={create.isPending}>
                <Plus size={16} />
                {t("Create key")}
              </Button>
            </form>
            <ErrorNotice error={keys.error ?? create.error ?? revoke.error} />
            {secret && (
              <div className="moe-notice secret" data-tone="warning">
                <strong className="moe-notice__title">
                  {t("Copy this key now. It will not be shown again.")}
                </strong>
                <Input
                  className="mono"
                  aria-label={t("New API key")}
                  readOnly
                  value={secret}
                  onFocus={(e) => e.target.select()}
                />
                <Button
                  onClick={() => {
                    setSecret("");
                    create.reset();
                  }}
                >
                  {t("I’ve saved it")}
                </Button>
              </div>
            )}
            {keys.isPending ? (
              <Loading label={t("Loading keys…")} />
            ) : keys.data?.data.length ? (
              <ul className="rows flush">
                {keys.data.data.map((key) => (
                  <li className="row" key={key.id}>
                    <span className="row-main">
                      <strong>{key.name}</strong>
                      <span className="mono">
                        <code>{key.prefix}…</code>
                        {key.created_at && (
                          <small className="key-date">
                            {t("Created {{date}}", {
                              date: formattedDate(key.created_at),
                            })}
                          </small>
                        )}
                      </span>
                    </span>
                    <IconButton
                      className="danger"
                      label={t("Revoke {{name}}", { name: key.name })}
                      onClick={() => {
                        if (
                          window.confirm(
                            t(
                              "Revoke {{name}}? Applications using it will lose access.",
                              { name: key.name },
                            ),
                          )
                        )
                          revoke.mutate(key.id);
                      }}
                    >
                      <Trash2 size={16} />
                    </IconButton>
                  </li>
                ))}
              </ul>
            ) : (
              !keys.error && <p className="quiet">{t("No API keys yet.")}</p>
            )}
          </div>
        </section>
        <section className="moe-panel" aria-labelledby="access-providers">
          <header className="moe-panel__header">
            <h2 className="moe-panel__title" id="access-providers">
              {t("Your providers")}
            </h2>
            <Lock size={13} aria-hidden="true" />
          </header>
          <div className="moe-panel__body">
            <form
              className="provider-form"
              onSubmit={(e) => {
                e.preventDefault();
                saveProvider.mutate();
              }}
            >
              <div className="form-row">
                <Field label={t("API type")}>
                  <Select
                    aria-label={t("API type")}
                    value={protocol}
                    onChange={(e) =>
                      setProtocol(e.target.value as "openai" | "anthropic")
                    }
                  >
                    <option value="openai">{t("OpenAI-compatible API")}</option>
                    <option value="anthropic">Anthropic</option>
                  </Select>
                </Field>
                <Field label={t("Connection name (optional)")}>
                  <Input
                    value={connectionName}
                    onChange={(e) => setConnectionName(e.target.value)}
                    maxLength={100}
                    placeholder={t("Personal endpoint")}
                  />
                </Field>
              </div>
              <Field label={t("Base URL")}>
                <Input
                  className="mono"
                  type="url"
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  required
                  placeholder={
                    protocol === "anthropic"
                      ? "https://api.anthropic.com/v1"
                      : "https://api.example.com/v1"
                  }
                  autoComplete="off"
                  spellCheck={false}
                />
              </Field>
              <Field label={t("Provider API key")}>
                <Input
                  className="mono"
                  type="password"
                  autoComplete="off"
                  aria-label={t("Provider API key")}
                  value={providerKey}
                  onChange={(e) => setProviderKey(e.target.value)}
                  required
                  placeholder={t("API key")}
                />
              </Field>
              <Button
                type="submit"
                className="provider-save"
                disabled={saveProvider.isPending}
              >
                {t("Save key")}
              </Button>
            </form>
            <ErrorNotice
              error={
                providers.error ?? saveProvider.error ?? removeProvider.error
              }
            />
            {!!providers.data?.data.length && (
              <ul className="rows flush">
                {providers.data.data.map((p) => (
                  <li className="row provider-row" key={p.id}>
                    <span className="row-main">
                      <strong>
                        {p.name ??
                          p.provider ??
                          (p.protocol === "anthropic"
                            ? "Anthropic"
                            : t("OpenAI-compatible API"))}
                      </strong>
                      {p.base_url && <code className="mono">{p.base_url}</code>}
                    </span>
                    <Button
                      variant="danger"
                      onClick={() => {
                        if (
                          window.confirm(
                            t("Remove {{provider}} key?", {
                              provider: p.name ?? p.provider ?? p.protocol,
                            }),
                          )
                        )
                          removeProvider.mutate(p.id);
                      }}
                    >
                      {t("Remove")}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>
        <section
          className="moe-panel diagnostics"
          aria-labelledby="access-diagnostics"
        >
          <header className="moe-panel__header">
            <h2 className="moe-panel__title" id="access-diagnostics">
              {t("Diagnostics")}
            </h2>
          </header>
          <div className="moe-panel__body diagnostics-body">
            <div className="diagnostics-form">
              <div className="form-row">
                <Field label={t("Error code")}>
                  <Input
                    className="mono"
                    value={errorCode}
                    onChange={(e) => {
                      setErrorCode(
                        e.target.value.replace(/[^a-zA-Z0-9_.:-]/g, ""),
                      );
                      setConsent(false);
                    }}
                    maxLength={64}
                    placeholder={t("Optional")}
                  />
                </Field>
                <Field label={t("Request ID")}>
                  <Input
                    className="mono"
                    value={requestId}
                    onChange={(e) => {
                      setRequestId(
                        e.target.value.replace(/[^a-zA-Z0-9_.:-]/g, ""),
                      );
                      setConsent(false);
                    }}
                    maxLength={128}
                    placeholder={t("Optional")}
                  />
                </Field>
              </div>
              <Check
                checked={consent}
                onChange={(e) => setConsent(e.target.checked)}
              >
                {t("I authorize sending this diagnostic payload.")}
              </Check>
              <Button
                disabled={!consent || diagnostics.isPending}
                onClick={() => diagnostics.mutate()}
              >
                <Send size={15} />
                {t("Send diagnostics")}
              </Button>
              {diagnostics.isSuccess && (
                <p role="status" className="confirmed">
                  <Clover size={15} aria-hidden="true" />
                  {t("Diagnostic received.")}
                </p>
              )}
              <ErrorNotice error={diagnostics.error} />
            </div>
            <pre className="payload">
              {JSON.stringify(diagnosticPayload, null, 2)}
            </pre>
          </div>
        </section>
      </div>
    </>
  );
}
