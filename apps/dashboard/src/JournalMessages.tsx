import { memo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { MessageContent } from "./MessageContent";
import type { JournalEntry } from "./session-data";

/* Alignment and fill already say who spoke, so the role label stays available
 * to assistive technology only. A queued message keeps a visible label because
 * its state is not otherwise apparent. */
export function Bubble({
  role,
  label,
  queued,
  streaming,
  children,
}: {
  role: string;
  label: string;
  queued?: boolean;
  streaming?: boolean;
  children: ReactNode;
}) {
  const author =
    role === "user" ? "user" : role === "assistant" ? undefined : "system";
  return (
    <article
      className="moe-message-bubble"
      data-author={author}
      data-tone={queued ? "outline" : undefined}
      data-streaming={streaming || undefined}
    >
      <span
        className={queued ? "moe-message-bubble__meta" : "moe-visually-hidden"}
      >
        {label}
      </span>
      <div className="moe-message-bubble__content">{children}</div>
    </article>
  );
}

const JournalMessage = memo(function JournalMessage({
  message,
  label,
}: Pick<JournalEntry, "message"> & { label: string }) {
  return (
    <Bubble role={message.role} label={label}>
      <MessageContent content={message.content} />
    </Bubble>
  );
});

export const JournalMessages = memo(function JournalMessages({
  entries,
}: {
  entries: readonly JournalEntry[];
}) {
  const { t } = useTranslation();
  return entries.map(({ sequence, message }) => (
    <JournalMessage key={sequence} message={message} label={t(message.role)} />
  ));
});
