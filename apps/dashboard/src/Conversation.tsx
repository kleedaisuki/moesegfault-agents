import { useTranslation } from "react-i18next";
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  Plus,
  X,
  Send,
  Paperclip,
  RefreshCw,
} from "lucide-react";
import { request, json, type Agent, type Session } from "./api";
import { sessionPollInterval } from "./polling";
import {
  Button,
  Empty,
  ErrorNotice,
  IconButton,
  Input,
  Sigil,
  Textarea,
} from "./ui";
import { SessionWorkspace } from "./SessionWorkspace";
import {
  sessionView,
  useSessionJournal,
  type SessionView,
} from "./session-data";
import { Attachments, type Attachment } from "./Attachments";
import { streamResponse } from "./responses-stream";
import { MessageContent } from "./MessageContent";
import { Bubble, JournalMessages } from "./JournalMessages";
export function Conversation({
  agent,
  back,
}: {
  agent: Agent;
  back: () => void;
}) {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const [sessionId, setSessionId] = useState("");
  const [resumeId, setResumeId] = useState("");
  const sessions = useQuery({
    queryKey: ["sessions", agent.id],
    queryFn: () =>
      request<{ data: Session[] }>(
        `/v1/agents/${encodeURIComponent(agent.id)}/sessions`,
      ),
  });
  const [content, setContent] = useState("");
  const [instructions, setInstructions] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [choosingFiles, setChoosingFiles] = useState(false);
  const [streamId, setStreamId] = useState<string | null>(null);
  const [partial, setPartial] = useState("");
  const streamController = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      streamController.current?.abort();
    },
    [sessionId],
  );
  const run = useMutation({
    mutationFn: async ({
      id,
      content,
      files,
      instructions,
      previousResponseId,
    }: {
      id: string;
      content: string;
      files: Attachment[];
      instructions: string;
      previousResponseId?: string | null;
      historyEnd: number;
    }) => {
      const controller = new AbortController();
      streamController.current = controller;
      setStreamId(id);
      setPartial("");
      setContent("");
      setAttachments([]);
      return streamResponse(
        {
          ...json("POST", {
            model: agent.id,
            input: [
              {
                role: "user",
                content: [
                  ...(content.trim()
                    ? [{ type: "input_text", text: content }]
                    : []),
                  ...files.map((file) => ({
                    type: [
                      "image/png",
                      "image/jpeg",
                      "image/gif",
                      "image/webp",
                    ].includes(file.content_type ?? "")
                      ? "input_image"
                      : "input_file",
                    file_id: file.id,
                  })),
                ],
              },
            ],
            ...(previousResponseId
              ? { previous_response_id: previousResponseId }
              : {}),
            ...(instructions.trim() ? { instructions } : {}),
            stream: true,
          }),
          headers: { "X-Agents-Session": id },
          signal: controller.signal,
        },
        (delta) => setPartial((previous) => previous + delta),
      );
    },
    onSettled: async (_data, _error, variables) => {
      await Promise.all([
        cache.invalidateQueries({ queryKey: ["session", variables.id] }),
        cache.invalidateQueries({
          queryKey: ["session-messages", variables.id],
        }),
      ]);
      setStreamId((current) => (current === variables.id ? null : current));
    },
  });
  const session = useQuery({
    queryKey: ["session", sessionId],
    enabled: !!sessionId,
    queryFn: ({ signal }) =>
      sessionView(
        sessionId,
        cache.getQueryData<SessionView>(["session", sessionId]),
        signal,
      ),
    select: (data) => data.session,
    staleTime: 5_000,
    refetchOnWindowFocus: true,
    refetchIntervalInBackground: false,
    refetchInterval: (query) =>
      streamId === sessionId
        ? false
        : sessionPollInterval(
            query.state.data?.session,
            query.state.error,
            query.state.fetchFailureCount,
          ),
  });
  const journal = useSessionJournal(sessionId, session.data?.message_count);
  const active = session.data?.status === "running" || streamId === sessionId;
  const awaitingTools = !!session.data?.pending_local_calls?.length;
  const create = useMutation({
    mutationFn: () =>
      request<Session>(
        `/v1/agents/${encodeURIComponent(agent.id)}/sessions`,
        json("POST", {}),
      ),
    onSuccess: (data) => {
      setSessionId(data.id);
      cache.setQueryData<{ data: Session[] }>(
        ["sessions", agent.id],
        (previous) => ({ data: [data, ...(previous?.data ?? [])] }),
      );
    },
  });
  const send = useMutation({
    mutationFn: () =>
      request(
        `/v1/sessions/${encodeURIComponent(sessionId)}/messages`,
        json("POST", { content }),
      ),
    onSuccess: () => {
      setContent("");
      session.refetch();
    },
  });
  const resume = useMutation({
    mutationFn: () =>
      request(
        `/v1/sessions/${encodeURIComponent(sessionId)}/resume`,
        json("POST", {}),
      ),
    onSuccess: () => {
      session.refetch();
      sessions.refetch();
    },
  });
  const end = useMutation({
    mutationFn: () =>
      request(`/v1/sessions/${encodeURIComponent(sessionId)}`, json("DELETE")),
    onSuccess: () => {
      session.refetch();
      sessions.refetch();
    },
  });
  const status = session.data?.status ?? "Connecting";
  return (
    <>
      <Button variant="ghost" className="back" onClick={back}>
        <ArrowLeft size={16} aria-hidden="true" />
        {t("All agents")}
      </Button>
      <header className="page-head agent-head">
        <Sigil seed={agent.id} size={48} />
        <div>
          <h1>{agent.name}</h1>
          <p className="mono">
            {agent.model.model}
            <span aria-hidden="true"> · </span>
            {agent.id}
          </p>
        </div>
        <Button onClick={() => create.mutate()} disabled={create.isPending}>
          <Plus size={16} />
          {t("New session")}
        </Button>
      </header>
      <ErrorNotice
        error={
          create.error ??
          sessions.error ??
          session.error ??
          journal.error ??
          journal.olderError ??
          send.error ??
          (run.error instanceof DOMException && run.error.name === "AbortError"
            ? null
            : run.error) ??
          end.error ??
          resume.error ??
          session.data?.last_error
        }
      />
      <div className="convo-layout">
        <aside className="sessions">
          <form
            className="resume"
            onSubmit={(e) => {
              e.preventDefault();
              setSessionId(resumeId.trim());
            }}
          >
            <Input
              className="mono"
              aria-label={t("Session ID")}
              placeholder={t("Resume by session ID")}
              value={resumeId}
              onChange={(e) => setResumeId(e.target.value)}
            />
            <IconButton
              type="submit"
              variant="secondary"
              label={t("Open")}
              disabled={!resumeId.trim()}
            >
              <ArrowRight size={16} />
            </IconButton>
          </form>
          {!!sessions.data?.data.length && (
            <div className="session-list" aria-label={t("Sessions")}>
              {sessions.data.data.map((item) => {
                const itemStatus =
                  item.id === sessionId
                    ? (session.data?.status ?? item.status ?? "Connecting")
                    : (item.status ?? "Connecting");
                return (
                  <button
                    aria-current={item.id === sessionId || undefined}
                    key={item.id}
                    onClick={() => setSessionId(item.id)}
                  >
                    <span className="session-dot" data-status={itemStatus} />
                    <span className="mono">{item.id.slice(0, 8)}</span>
                    <small>{t(itemStatus)}</small>
                  </button>
                );
              })}
            </div>
          )}
        </aside>
        {!sessionId ? (
          <Empty title={t("No session selected")}>
            <Button
              variant="primary"
              onClick={() => create.mutate()}
              disabled={create.isPending}
            >
              {t("Start a session")}
            </Button>
          </Empty>
        ) : (
          <section className="conversation">
            <header className="conversation-bar">
              <span className="session-dot" data-status={status} />
              <span className="conversation-status">{t(status)}</span>
              <span className="mono conversation-id">{sessionId}</span>
              <IconButton
                label={t("Refresh conversation")}
                disabled={session.isFetching || journal.isFetching}
                onClick={() => {
                  void session.refetch();
                  void journal.refetch();
                }}
              >
                <RefreshCw size={16} />
              </IconButton>
              <IconButton
                label={t("Close session")}
                disabled={end.isPending}
                onClick={() => {
                  if (
                    window.confirm(
                      t("Close this session and persist its workspace?"),
                    )
                  )
                    end.mutate();
                }}
              >
                <X size={16} />
              </IconButton>
            </header>
            {agent.workspace && session.data && (
              <SessionWorkspace key={sessionId} session={session.data} />
            )}
            <div className="messages" aria-live="polite">
              {awaitingTools && (
                <div className="moe-notice" data-tone="warning">
                  <strong className="moe-notice__title">
                    {t("Waiting for local tools")}
                  </strong>
                  <p>
                    {t(
                      "Return these function results from the client that started this response.",
                    )}
                  </p>
                  <ul className="tool-calls">
                    {session.data?.pending_local_calls?.map((call) => (
                      <li key={call.call_id}>
                        <code>{call.name}</code>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {journal.data?.has_older && (
                <Button
                  variant="ghost"
                  className="history-more"
                  disabled={journal.loadingOlder}
                  onClick={() => journal.loadOlder()}
                >
                  {t(
                    journal.loadingOlder ? "Loading…" : "Load earlier messages",
                  )}
                </Button>
              )}
              {session.data?.status === "closed" && (
                <div className="moe-notice archived" data-tone="neutral">
                  <strong className="moe-notice__title">
                    {t("Session archived")}
                  </strong>
                  <Button
                    onClick={() => resume.mutate()}
                    disabled={resume.isPending}
                  >
                    {t("Resume session")}
                  </Button>
                </div>
              )}
              {journal.data?.data.length ? (
                <JournalMessages entries={journal.data.data} />
              ) : (
                streamId !== sessionId && <Sigil seed={agent.id} size={72} />
              )}
              {streamId === sessionId && (
                <>
                  {journal.data?.data.find(
                    (entry) => entry.sequence === run.variables?.historyEnd,
                  )?.message.content !== run.variables?.content && (
                    <Bubble role="user" label={t("user")}>
                      <p>{run.variables?.content}</p>
                    </Bubble>
                  )}
                  <Bubble role="assistant" label={t("assistant")} streaming>
                    <p>{partial || t("Working…")}</p>
                  </Bubble>
                </>
              )}
              {session.data?.pending_messages?.map((m, i) => (
                <Bubble
                  role="user"
                  label={t("queued")}
                  key={`pending-${i}`}
                  queued
                >
                  <MessageContent content={m.content} />
                </Bubble>
              ))}
            </div>
            <form
              className="composer"
              onSubmit={(e) => {
                e.preventDefault();
                if (awaitingTools || (active && attachments.length)) return;
                if (active) send.mutate();
                else
                  run.mutate({
                    id: sessionId,
                    content,
                    files: attachments,
                    instructions,
                    previousResponseId: session.data?.latest_response_id,
                    historyEnd: journal.data?.end ?? 0,
                  });
              }}
            >
              {!!attachments.length && (
                <div className="attachment-chips">
                  {attachments.map((file) => (
                    <span
                      key={file.id}
                      className="moe-badge"
                      data-tone="neutral"
                    >
                      <Paperclip size={12} aria-hidden="true" />
                      <span className="chip-name">{file.filename}</span>
                      <button
                        type="button"
                        className="chip-remove"
                        aria-label={t("Remove {{name}}", {
                          name: file.filename,
                        })}
                        onClick={() =>
                          setAttachments((previous) =>
                            previous.filter((value) => value.id !== file.id),
                          )
                        }
                      >
                        <X size={12} />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <textarea
                className="composer-input"
                aria-label={t("Message or steering instruction")}
                placeholder={t("A task, a question, a new direction…")}
                value={content}
                onChange={(e) => setContent(e.target.value)}
                rows={2}
                required={!attachments.length}
                disabled={awaitingTools}
              />
              <footer>
                <IconButton
                  label={t("Attach files")}
                  disabled={
                    active || awaitingTools || session.data?.status === "closed"
                  }
                  onClick={() => setChoosingFiles(true)}
                >
                  <Paperclip size={16} />
                </IconButton>
                <details className="response-instructions">
                  <summary>{t("Response instructions")}</summary>
                  <label
                    className="moe-visually-hidden"
                    htmlFor="response-instructions"
                  >
                    {t("Response instructions")}
                  </label>
                  <Textarea
                    id="response-instructions"
                    value={instructions}
                    onChange={(event) => setInstructions(event.target.value)}
                    rows={3}
                    disabled={active || awaitingTools}
                  />
                </details>
                {session.data?.context_tokens !== undefined && (
                  <span className="mono context-tokens">
                    {t("contextTokens", { count: session.data.context_tokens })}
                  </span>
                )}
                <Button
                  type="submit"
                  variant="primary"
                  className="send"
                  disabled={
                    (!content.trim() && !attachments.length) ||
                    send.isPending ||
                    awaitingTools ||
                    (active && !!attachments.length) ||
                    session.data?.status === "closed"
                  }
                >
                  <Send size={15} />
                  {send.isPending ? t("Sending…") : t("Send")}
                </Button>
              </footer>
            </form>
          </section>
        )}
      </div>
      {choosingFiles && (
        <Attachments
          selected={attachments}
          apply={setAttachments}
          close={() => setChoosingFiles(false)}
        />
      )}
    </>
  );
}
