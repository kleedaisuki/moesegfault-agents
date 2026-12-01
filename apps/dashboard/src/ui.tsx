import { useTranslation } from "react-i18next";
import {
  useEffect,
  useId,
  useRef,
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import { ChevronDown, Clover, X } from "lucide-react";
import { ApiError, localizedError } from "./api";

type Variant = "primary" | "secondary" | "ghost" | "danger";
type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: Variant;
};

/* Thin bindings to the moeSegFault Style class contract. Each view keeps one
 * primary action; everything else defaults to secondary. */
export function Button({
  variant = "secondary",
  className,
  ...props
}: ButtonProps) {
  return (
    <button
      {...props}
      className={join("moe-button", className)}
      data-variant={variant}
    />
  );
}

export function IconButton({
  label,
  variant = "ghost",
  ...props
}: Omit<ButtonProps, "aria-label"> & { label: string }) {
  return (
    <Button {...props} variant={variant} aria-label={label} data-icon-only />
  );
}

export function LinkButton({
  variant = "secondary",
  className,
  ...props
}: AnchorHTMLAttributes<HTMLAnchorElement> & { variant?: Variant }) {
  return (
    <a
      {...props}
      className={join("moe-button", className)}
      data-variant={variant}
    />
  );
}

export function Field({
  label,
  children,
  className,
}: {
  label: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={join("moe-field", className)}>
      <span className="moe-field__label">{label}</span>
      {children}
    </label>
  );
}

export function Input({
  className,
  ...props
}: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={join("moe-input", className)} />;
}

export function Textarea({
  className,
  ...props
}: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} className={join("moe-input", className)} />;
}

export function Select({
  className,
  ...props
}: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <span className={join("moe-select", className)}>
      <select {...props} className="moe-input" />
      <ChevronDown size={14} aria-hidden="true" />
    </span>
  );
}

export function Check({
  children,
  className,
  ...props
}: Omit<InputHTMLAttributes<HTMLInputElement>, "type"> & {
  children: ReactNode;
}) {
  return (
    <label className={join("moe-choice", className)}>
      <input {...props} type="checkbox" className="moe-choice__input" />
      <span>{children}</span>
    </label>
  );
}

export function ErrorNotice({ error }: { error: unknown }) {
  const { t } = useTranslation();
  if (!error) return null;
  return (
    <div role="alert" className="moe-notice" data-tone="danger">
      <strong className="moe-notice__title">{localizedError(error)}</strong>
      {error instanceof ApiError && error.status === 401 && (
        <p>
          <a href="/auth/login?return_to=/">{t("Sign in again")}</a>
        </p>
      )}
      {error instanceof ApiError && error.requestId && (
        <small className="mono">
          {t("Request")} {error.requestId}
        </small>
      )}
    </div>
  );
}

export function Empty({
  title,
  children,
}: {
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="moe-empty">
      <Clover className="moe-empty__icon" size={22} aria-hidden="true" />
      <h3 className="moe-empty__title">{title}</h3>
      {children && <div className="moe-empty__actions">{children}</div>}
    </div>
  );
}

export function Loading({ label }: { label: string }) {
  return (
    <div className="loading" role="status">
      <span className="moe-spinner" aria-hidden="true" />
      <span>{label}</span>
    </div>
  );
}

export function Modal({
  title,
  children,
  close,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
}) {
  const { t } = useTranslation();
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef(
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null,
  );
  const closeRef = useRef(close);
  closeRef.current = close;
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => {
      element.close();
      queueMicrotask(() => {
        if (!element.isConnected && trigger.current?.isConnected)
          trigger.current.focus();
      });
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      className="moe-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        closeRef.current();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <section className="modal">
        <header className="moe-dialog__header">
          <h2 className="moe-dialog__title" id={titleId}>
            {title}
          </h2>
          <IconButton label={t("Close dialog")} onClick={close}>
            <X size={16} />
          </IconButton>
        </header>
        <div className="modal-body">{children}</div>
      </section>
    </dialog>
  );
}

export function Failure({ error }: { error: unknown }) {
  const { t } = useTranslation();
  return (
    <main className="failure">
      <ErrorNotice error={error} />
      <Button variant="primary" onClick={() => window.location.reload()}>
        {t("Reload")}
      </Button>
    </main>
  );
}

/* A 5×5 mirrored pixel glyph derived from a stable identifier, so every agent
 * is recognisable at a glance without a caption. FNV-1a keeps it deterministic
 * and dependency free; it is decoration, never identity evidence. */
export function Sigil({ seed, size = 40 }: { seed: string; size?: number }) {
  let hash = 0x811c9dc5;
  for (const char of seed) {
    hash ^= char.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  // Every sigil carries one honey pixel on its spine, echoing the brand spark.
  const spark = (hash >>> 15) % 5;
  const cells: ReactNode[] = [];
  for (let row = 0; row < 5; row++)
    for (let column = 0; column < 3; column++) {
      const honey = column === 2 && row === spark;
      if (!honey && !((hash >>> (row * 3 + column)) & 1)) continue;
      for (const x of column === 2 ? [2] : [column, 4 - column])
        cells.push(
          <rect
            key={`${row}-${x}`}
            x={x + 1}
            y={row + 1}
            width="1"
            height="1"
            className={honey ? "sigil-spark" : undefined}
          />,
        );
    }
  return (
    <svg
      className="sigil"
      viewBox="0 0 7 7"
      width={size}
      height={size}
      aria-hidden="true"
      shapeRendering="crispEdges"
    >
      {cells}
    </svg>
  );
}

/* Ordered (Bayer 8×8) dither: density ramps across the strip instead of
 * opacity, so the palette stays flat. One SVG pattern tile repeats vertically. */
const bayer = [
  0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36,
  14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41,
  51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23,
  61, 29, 53, 21,
];
const ditherColumns = 16;
const ditherCells = Array.from({ length: ditherColumns * 8 }, (_, index) => {
  const x = index % ditherColumns;
  const y = Math.floor(index / ditherColumns);
  return (x + 0.5) / ditherColumns > (bayer[y * 8 + (x % 8)] + 0.5) / 64
    ? [x, y]
    : null;
}).filter((cell): cell is number[] => cell !== null);

export function Dither({
  className,
  vertical = false,
}: {
  className?: string;
  vertical?: boolean;
}) {
  const id = `dither${useId().replace(/[^\w-]/g, "")}`;
  const [width, height] = vertical
    ? [8 * 5, ditherColumns * 5]
    : [ditherColumns * 5, 8 * 5];
  return (
    <svg className={join("dither", className)} aria-hidden="true">
      <defs>
        <pattern
          id={id}
          width={width}
          height={height}
          patternUnits="userSpaceOnUse"
        >
          {ditherCells.map(([x, y]) => (
            <rect
              key={`${x}-${y}`}
              x={(vertical ? y : x) * 5}
              y={(vertical ? x : y) * 5}
              width="5"
              height="5"
            />
          ))}
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill={`url(#${id})`} />
    </svg>
  );
}

function join(...names: (string | undefined | false)[]) {
  return names.filter(Boolean).join(" ");
}
