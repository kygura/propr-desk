// Small ports of tradespace's components (web/src/ui/components): Panel, Badge, StatusDot, Button, Segmented,
// MetricStat, DataTable, state blocks and EasedNumber. Looks come from the .panel/.btn/.badge/.seg classes in
// index.css and themes/hyperdash.css. No inline styles anywhere: the CSP (style-src via default-src) blocks them.
import { forwardRef, useRef, type ButtonHTMLAttributes, type KeyboardEvent, type ReactNode } from "react";
import { EASE_MS, useEased } from "./ease";

export function Panel({ title, aside, children, className = "" }: { title?: string; aside?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`panel ${className}`} aria-label={title}>
      {title && (
        <div className="panel-header">
          <h2 className="panel-title">{title}</h2>
          {aside && <div className="flex items-center gap-2">{aside}</div>}
        </div>
      )}
      <div className="panel-body">{children}</div>
    </section>
  );
}

export type Tone = "green" | "red" | "amber" | "info" | "gray";
const TONE_TEXT: Record<Tone, string> = { green: "text-green", red: "text-red-text", amber: "text-amber", info: "text-info", gray: "text-text-secondary" };
const TONE_BG: Record<Tone, string> = { green: "bg-green-bg", red: "bg-red-bg", amber: "bg-amber-bg", info: "bg-info-bg", gray: "bg-elevated" };

export function Badge({ tone, children, className = "" }: { tone: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={`badge badge--${tone} inline-flex items-center gap-1 px-1.5 py-0.5 text-xs rounded-badge font-control [text-transform:var(--control-case)] tracking-[var(--control-tracking)] font-[number:var(--control-weight)] ${TONE_TEXT[tone]} ${TONE_BG[tone]} ${className}`}>
      {children}
    </span>
  );
}

export type DotStatus = "ok" | "degraded" | "down" | "unknown";
const DOT: Record<DotStatus, string> = { ok: "bg-green", degraded: "bg-amber", down: "bg-red", unknown: "bg-text-secondary/40" };
/** Always pair with a text label at the call site. */
export const StatusDot = ({ status }: { status: DotStatus }) => (
  <span aria-hidden="true" className={`status-dot status-dot--${status} inline-block w-1.5 h-1.5 flex-shrink-0 ${DOT[status]}`} />
);

export type ButtonTier = "ghost" | "neutral" | "danger";
const BTN_BASE =
  "btn inline-flex items-center justify-center gap-1.5 rounded-control h-[var(--control-md)] px-2.5 text-xs border font-control [text-transform:var(--control-case)] tracking-[var(--control-tracking)] font-[number:var(--control-weight)] transition-colors duration-300 ease-out disabled:cursor-not-allowed";
const BTN_TIER: Record<ButtonTier, string> = {
  ghost: "border-border text-text-secondary hover:text-text-primary hover:bg-hover active:bg-active disabled:text-text-disabled disabled:border-border-subtle",
  neutral: "border-border bg-primary text-on-primary hover:bg-primary-hover active:bg-active disabled:text-text-disabled disabled:border-border-subtle disabled:bg-transparent",
  danger: "border-border text-red-text hover:bg-red-bg active:bg-active disabled:text-text-disabled disabled:border-border-subtle",
};
export const Button = forwardRef<HTMLButtonElement, ButtonHTMLAttributes<HTMLButtonElement> & { tier: ButtonTier }>(function Button({ tier, className = "", ...props }, ref) {
  return <button ref={ref} className={`${BTN_BASE} btn--${tier} ${BTN_TIER[tier]} ${className}`} {...props} />;
});

export interface SegmentOption<T extends string> { value: T; label: ReactNode; tone?: "green" | "red" }

/** One-of-N toggle: a radiogroup with roving focus (arrow keys move and select), like native radios. */
export function Segmented<T extends string>({ options, value, onChange, label, size = "md" }: { options: readonly SegmentOption<T>[]; value: T; onChange: (v: T) => void; label: string; size?: "sm" | "md" }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const checked = Math.max(0, options.findIndex((o) => o.value === value));
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = ({ ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 } as Record<string, number>)[e.key];
    if (step === undefined) return;
    e.preventDefault();
    const next = (checked + step + options.length) % options.length;
    refs.current[next]?.focus();
    onChange(options[next]!.value);
  };
  return (
    <div role="radiogroup" aria-label={label} onKeyDown={onKeyDown} className={`seg seg--${size}`}>
      {options.map((o, i) => (
        <button key={o.value} ref={(el) => { refs.current[i] = el; }} type="button" role="radio" aria-checked={i === checked} tabIndex={i === checked ? 0 : -1} data-tone={o.tone} onClick={() => onChange(o.value)} className="seg-item">
          {o.label}
        </button>
      ))}
    </div>
  );
}

/** Label over a tabular value (tradespace MetricStat/StatCell). */
export function Stat({ label, children, className = "" }: { label: string; children: ReactNode; className?: string }) {
  return (
    <div className={`metric flex flex-col gap-1 min-w-0 ${className}`}>
      <span className="metric-label text-xs text-text-secondary [text-transform:var(--label-case)] tracking-[var(--label-tracking)] font-[number:var(--label-weight)]">{label}</span>
      <span className="metric-value text-md tabular text-text-primary break-words">{children}</span>
    </div>
  );
}

export interface Column<T> { key: string; label: ReactNode; align?: "left" | "right"; className?: string; render: (row: T) => ReactNode }

/** Wide tables scroll inside their panel (.table-scroll), never the page. */
export function DataTable<T>({ columns, rows, rowKey }: { columns: Column<T>[]; rows: T[]; rowKey: (row: T) => string }) {
  return (
    <div className="table-scroll">
      <table className="dt w-full text-sm tabular border-collapse">
        <thead>
          <tr className="border-b border-border">
            {columns.map((c) => (
              <th key={c.key} className={`px-2 py-1.5 label whitespace-nowrap ${c.align === "right" ? "text-right" : "text-left"}`}>{c.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={rowKey(r)} className="border-b border-border-subtle h-[var(--row-h)]">
              {columns.map((c) => (
                <td key={c.key} className={`px-2 whitespace-nowrap ${c.align === "right" ? "text-right" : "text-left"} ${c.className ?? ""}`}>{c.render(r)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Loaded but empty: centered muted text. */
export const EmptyBlock = ({ label }: { label: string }) => (
  <div className="flex items-center justify-center py-8 px-3 text-center">
    <span className="state-title text-sm text-text-secondary">{label}</span>
  </div>
);

/** A failure, verbatim, in the soft down tint. */
export const ErrorBlock = ({ message }: { message: string }) => (
  <div role="alert" className="px-3 py-2 text-md text-red-text bg-red-bg rounded-control">{message}</div>
);

export const NoteBlock = ({ tone, role, children }: { tone: "green" | "amber"; role?: "status"; children: ReactNode }) => (
  <div role={role} className={`px-3 py-2 text-md rounded-control ${tone === "green" ? "text-green-text bg-green-bg" : "text-amber bg-amber-bg"}`}>{children}</div>
);

/** A number that eases into its new value instead of jumping (tradespace EasedNumber). */
export function EasedNumber({ value, format }: { value: number; format: (n: number) => string }) {
  const shown = useEased(Number.isFinite(value) ? value : NaN, EASE_MS);
  return <span className="tabular">{format(Number.isFinite(value) ? shown : value)}</span>;
}
