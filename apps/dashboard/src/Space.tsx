import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  Archive,
  Download,
  FileText,
  Pencil,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import { formattedDate, json, request } from "./api";
import {
  formattedBytes,
  spacePage,
  uploadSpaceFile,
  type SpaceFile,
  type SpaceInfo,
  type WorkspaceVersion,
} from "./space-api";
import {
  Button,
  Empty,
  ErrorNotice,
  Field,
  IconButton,
  Input,
  Loading,
  Modal,
} from "./ui";

export function Space() {
  const { t } = useTranslation();
  const [tab, setTab] = useState<"files" | "versions">("files");
  const [renaming, setRenaming] = useState(false);
  const space = useQuery({
    queryKey: ["space"],
    queryFn: ({ signal }) => request<SpaceInfo>("/v1/space", { signal }),
  });
  return (
    <>
      <header className="page-head">
        <div className="title-with-action">
          <h1>{space.data?.name || t("Space")}</h1>
          <IconButton
            label={t("Rename space")}
            onClick={() => setRenaming(true)}
            disabled={!space.data}
          >
            <Pencil size={16} />
          </IconButton>
        </div>
        {space.data && (
          <div className="space-storage">
            <span className="mono">
              <span className="moe-visually-hidden">
                {t("Space storage")}:{" "}
              </span>
              {formattedBytes(space.data.usage.bytes)} /{" "}
              {formattedBytes(space.data.usage.limit_bytes)}
            </span>
            <progress
              className="moe-progress"
              aria-hidden="true"
              max={space.data.usage.limit_bytes || 1}
              value={Math.min(
                space.data.usage.bytes,
                space.data.usage.limit_bytes || 1,
              )}
            />
          </div>
        )}
      </header>
      <ErrorNotice error={space.error} />
      <div
        className="moe-tabs__list"
        role="tablist"
        aria-label={t("Space contents")}
        onKeyDown={(event) => {
          if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key))
            return;
          event.preventDefault();
          const next =
            event.key === "Home"
              ? "files"
              : event.key === "End"
                ? "versions"
                : tab === "files"
                  ? "versions"
                  : "files";
          setTab(next);
          document.getElementById(`space-${next}-tab`)?.focus();
        }}
      >
        <button
          className="moe-tabs__tab"
          role="tab"
          id="space-files-tab"
          tabIndex={tab === "files" ? 0 : -1}
          aria-selected={tab === "files"}
          aria-controls="space-files-panel"
          onClick={() => setTab("files")}
        >
          {t("Files")}
        </button>
        <button
          className="moe-tabs__tab"
          role="tab"
          id="space-versions-tab"
          tabIndex={tab === "versions" ? 0 : -1}
          aria-selected={tab === "versions"}
          aria-controls="space-versions-panel"
          onClick={() => setTab("versions")}
        >
          {t("Workspace versions")}
        </button>
      </div>
      {tab === "files" ? (
        <div
          className="moe-tabs__panel"
          role="tabpanel"
          id="space-files-panel"
          aria-labelledby="space-files-tab"
        >
          <Files />
        </div>
      ) : (
        <div
          className="moe-tabs__panel"
          role="tabpanel"
          id="space-versions-panel"
          aria-labelledby="space-versions-tab"
        >
          <WorkspaceVersions />
        </div>
      )}
      {renaming && space.data && (
        <NameEditor
          title={t("Rename space")}
          value={space.data.name}
          path="/v1/space"
          field="name"
          queryKey="space"
          close={() => setRenaming(false)}
        />
      )}
    </>
  );
}

function Files() {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const picker = useRef<HTMLInputElement>(null);
  const [uploadingName, setUploadingName] = useState("");
  const [editing, setEditing] = useState<SpaceFile | null>(null);
  const files = useInfiniteQuery({
    queryKey: ["space-files"],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      spacePage<SpaceFile>("/v1/space/files", pageParam, signal),
    getNextPageParam: (page) =>
      page.has_more ? (page.last_id ?? undefined) : undefined,
  });
  const upload = useMutation({
    mutationFn: async (selected: File[]) => {
      for (const file of selected) {
        setUploadingName(file.name);
        await uploadSpaceFile(file);
      }
    },
    onSettled: () => {
      setUploadingName("");
      void cache.invalidateQueries({ queryKey: ["space-files"] });
      void cache.invalidateQueries({ queryKey: ["space"] });
    },
  });
  const remove = useMutation({
    mutationFn: (id: string) =>
      request(`/v1/space/files/${encodeURIComponent(id)}`, json("DELETE")),
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: ["space-files"] });
      void cache.invalidateQueries({ queryKey: ["space"] });
    },
  });
  const data = files.data?.pages.flatMap((page) => page.data) ?? [];
  return (
    <>
      <div className="space-toolbar">
        <input
          ref={picker}
          className="file-picker"
          type="file"
          multiple
          aria-label={t("Choose files")}
          onChange={(event) => {
            const selected = [...(event.target.files ?? [])];
            event.target.value = "";
            if (selected.length) upload.mutate(selected);
          }}
        />
        <Button
          variant="primary"
          onClick={() => picker.current?.click()}
          disabled={upload.isPending}
        >
          <Upload size={16} />
          {t(upload.isPending ? "Uploading…" : "Upload files")}
        </Button>
        <IconButton
          label={t("Refresh files")}
          onClick={() => void files.refetch()}
          disabled={files.isFetching}
        >
          <RefreshCw size={16} />
        </IconButton>
      </div>
      {upload.isPending && (
        <p role="status" className="quiet">
          {t("Uploading {{name}}…", { name: uploadingName })}
        </p>
      )}
      <ErrorNotice error={files.error ?? upload.error ?? remove.error} />
      {files.isPending ? (
        <Loading label={t("Loading…")} />
      ) : data.length ? (
        <section className="space-list" aria-label={t("Files")}>
          {data.map((file) => (
            <div className="space-row" key={file.id}>
              <FileText
                size={18}
                className="space-file-icon"
                aria-hidden="true"
              />
              <div className="space-item">
                <strong>{file.filename}</strong>
                <span className="mono">
                  {formattedBytes(file.bytes)}
                  <span aria-hidden="true"> · </span>
                  {formattedDate(file.created_at)}
                </span>
              </div>
              <div className="space-actions">
                <a
                  className="moe-button"
                  data-variant="ghost"
                  data-icon-only
                  href={`/v1/space/files/${encodeURIComponent(file.id)}/content`}
                  download
                  aria-label={t("Download {{name}}", { name: file.filename })}
                >
                  <Download size={16} />
                </a>
                <IconButton
                  label={t("Rename {{name}}", { name: file.filename })}
                  onClick={() => setEditing(file)}
                >
                  <Pencil size={16} />
                </IconButton>
                <IconButton
                  className="danger"
                  label={t("Delete {{name}}", { name: file.filename })}
                  disabled={remove.isPending}
                  onClick={() => {
                    if (
                      window.confirm(
                        t("Delete {{name}} from your space?", {
                          name: file.filename,
                        }),
                      )
                    )
                      remove.mutate(file.id);
                  }}
                >
                  <Trash2 size={16} />
                </IconButton>
              </div>
            </div>
          ))}
        </section>
      ) : (
        !files.error && <Empty title={t("No files")} />
      )}
      {files.hasNextPage && (
        <Button
          variant="ghost"
          className="space-more"
          disabled={files.isFetchingNextPage}
          onClick={() => void files.fetchNextPage()}
        >
          {t(files.isFetchingNextPage ? "Loading…" : "Load more")}
        </Button>
      )}
      {editing && (
        <NameEditor
          title={t("Rename file")}
          value={editing.filename}
          path={`/v1/space/files/${encodeURIComponent(editing.id)}`}
          field="filename"
          queryKey="space-files"
          close={() => setEditing(null)}
        />
      )}
    </>
  );
}

function WorkspaceVersions() {
  const { t } = useTranslation();
  const versions = useInfiniteQuery({
    queryKey: ["workspace-versions"],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      spacePage<WorkspaceVersion>(
        "/v1/space/workspace-versions",
        pageParam,
        signal,
      ),
    getNextPageParam: (page) =>
      page.has_more ? (page.last_id ?? undefined) : undefined,
  });
  const data = versions.data?.pages.flatMap((page) => page.data) ?? [];
  return (
    <>
      <div className="space-toolbar">
        <IconButton
          label={t("Refresh workspace versions")}
          onClick={() => void versions.refetch()}
          disabled={versions.isFetching}
        >
          <RefreshCw size={16} />
        </IconButton>
      </div>
      <ErrorNotice error={versions.error} />
      {versions.isPending ? (
        <Loading label={t("Loading…")} />
      ) : data.length ? (
        <section className="space-list" aria-label={t("Workspace versions")}>
          {data.map((version) => (
            <div className="space-row" key={version.id}>
              <Archive
                size={18}
                className="space-file-icon"
                aria-hidden="true"
              />
              <div className="space-item">
                <strong>{version.name || version.id}</strong>
                <span className="mono">
                  {formattedBytes(version.archive_bytes)}
                  <span aria-hidden="true"> · </span>
                  {formattedDate(version.created_at_ms)}
                </span>
              </div>
              <a
                className="moe-button"
                data-variant="ghost"
                data-icon-only
                href={`/v1/space/workspace-versions/${encodeURIComponent(version.id)}/content`}
                download
                aria-label={t("Download {{name}}", {
                  name: version.name || version.id,
                })}
              >
                <Download size={16} />
              </a>
            </div>
          ))}
        </section>
      ) : (
        !versions.error && <Empty title={t("No workspace versions")} />
      )}
      {versions.hasNextPage && (
        <Button
          variant="ghost"
          className="space-more"
          disabled={versions.isFetchingNextPage}
          onClick={() => void versions.fetchNextPage()}
        >
          {t(versions.isFetchingNextPage ? "Loading…" : "Load more")}
        </Button>
      )}
    </>
  );
}

function NameEditor({
  title,
  value,
  path,
  field,
  queryKey,
  close,
}: {
  title: string;
  value: string;
  path: string;
  field: "name" | "filename";
  queryKey: string;
  close: () => void;
}) {
  const { t } = useTranslation();
  const cache = useQueryClient();
  const [name, setName] = useState(value);
  const save = useMutation({
    mutationFn: () => request(path, json("PATCH", { [field]: name.trim() })),
    onSuccess: () => {
      void cache.invalidateQueries({ queryKey: [queryKey] });
      close();
    },
  });
  return (
    <Modal title={title} close={close}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate();
        }}
      >
        <Field label={t("Name")}>
          <Input
            required
            maxLength={field === "filename" ? 255 : 100}
            value={name}
            onChange={(event) => setName(event.target.value)}
            autoComplete="off"
          />
        </Field>
        <ErrorNotice error={save.error} />
        <footer>
          <Button type="button" onClick={close}>
            {t("Cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={!name.trim() || save.isPending}
          >
            {t(save.isPending ? "Saving…" : "Save")}
          </Button>
        </footer>
      </form>
    </Modal>
  );
}
