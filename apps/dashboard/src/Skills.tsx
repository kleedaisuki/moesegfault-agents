import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { BookOpen, Plus, Pencil, Trash2 } from "lucide-react";
import { request, json, type Skill } from "./api";
import {
  Button,
  Empty,
  ErrorNotice,
  Field,
  IconButton,
  Input,
  Loading,
  Modal,
  Textarea,
} from "./ui";
export function Skills() {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const skills = useQuery({
    queryKey: ["skills"],
    queryFn: () => request<{ data: Skill[] }>("/v1/skills"),
    staleTime: 300_000,
  });
  const [editing, setEditing] = useState<Skill | "new" | null>(null);
  const remove = useMutation({
    mutationFn: (name: string) =>
      request(`/v1/skills/${encodeURIComponent(name)}`, json("DELETE")),
    onSuccess: () => cache.invalidateQueries({ queryKey: ["skills"] }),
  });
  return (
    <>
      <header className="page-head">
        <h1>
          {t("Skills")}
          <span className="tally">{skills.data?.data.length ?? "—"}</span>
        </h1>
        <Button variant="primary" onClick={() => setEditing("new")}>
          <Plus size={16} />
          {t("New skill")}
        </Button>
      </header>
      <ErrorNotice error={skills.error ?? remove.error} />
      {skills.isPending ? (
        <Loading label={t("Loading…")} />
      ) : skills.data?.data.length ? (
        <ul className="rows">
          {skills.data.data.map((skill) => (
            <li className="row" key={skill.name}>
              <BookOpen size={16} aria-hidden="true" className="row-icon" />
              <strong className="mono">{skill.name}</strong>
              {skill.source === "deployment" && (
                <span className="moe-badge" data-tone="neutral">
                  {t("Built-in")}
                </span>
              )}
              <div className="row-actions">
                <IconButton
                  label={t(
                    skill.source === "deployment"
                      ? "Customize {{name}}"
                      : "Edit {{name}}",
                    { name: skill.name },
                  )}
                  onClick={() => setEditing(skill)}
                >
                  <Pencil size={16} />
                </IconButton>
                <IconButton
                  className="danger"
                  label={t("Delete {{name}}", { name: skill.name })}
                  disabled={remove.isPending || skill.source === "deployment"}
                  onClick={() => {
                    if (
                      window.confirm(
                        t(
                          "Delete {{name}}? Existing sessions keep their pinned version.",
                          { name: skill.name },
                        ),
                      )
                    )
                      remove.mutate(skill.name);
                  }}
                >
                  <Trash2 size={16} />
                </IconButton>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        !skills.error && <Empty title={t("No skills")} />
      )}
      {editing && (
        <SkillEditor
          skill={editing === "new" ? undefined : editing}
          close={() => setEditing(null)}
        />
      )}
    </>
  );
}
function SkillEditor({ skill, close }: { skill?: Skill; close: () => void }) {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const [name, setName] = useState(skill?.name ?? "");
  const [instructions, setInstructions] = useState(skill?.instructions ?? "");
  const save = useMutation({
    mutationFn: () => {
      if (new TextEncoder().encode(instructions).byteLength > 49152)
        throw new Error("Instructions exceed 48 KiB.");
      return request(
        skill && skill.source !== "deployment"
          ? `/v1/skills/${encodeURIComponent(skill.name)}`
          : "/v1/skills",
        json(
          skill && skill.source !== "deployment" ? "PUT" : "POST",
          skill && skill.source !== "deployment"
            ? { instructions }
            : { name, instructions },
        ),
      );
    },
    onSuccess: () => {
      cache.invalidateQueries({ queryKey: ["skills"] });
      close();
    },
  });
  return (
    <Modal
      title={t(
        skill?.source === "deployment"
          ? "Customize skill"
          : skill
            ? "Edit skill"
            : "New skill",
      )}
      close={close}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save.mutate();
        }}
      >
        <Field label={t("Name")}>
          <Input
            className="mono"
            required
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={!!skill}
            maxLength={64}
            pattern="[a-z0-9_-]+"
            autoComplete="off"
          />
        </Field>
        <Field label={t("Instructions")}>
          <Textarea
            className="mono"
            required
            value={instructions}
            onChange={(e) => setInstructions(e.target.value)}
            rows={10}
            maxLength={49152}
          />
        </Field>
        <ErrorNotice error={save.error} />
        <footer>
          <Button type="button" onClick={close}>
            {t("Cancel")}
          </Button>
          <Button type="submit" variant="primary" disabled={save.isPending}>
            {t(save.isPending ? "Saving…" : "Save skill")}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
