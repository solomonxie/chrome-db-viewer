import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { Env } from "@core/types";
import { ENGINE, ENV_VAR } from "../lib/format";
import { fuzzyMatch, markRuns } from "../lib/fuzzy";
import { BRAND_ICONS } from "./brandIcons";

export function Modal(props: { title: ReactNode; onClose: () => void; wide?: boolean; children: ReactNode; actions?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    const first = ref.current?.querySelector<HTMLElement>("[autofocus], input, select, textarea, button");
    first?.focus();
    return () => prev?.focus?.();
  }, []);
  return (
    <div
      className="scrim"
      onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          props.onClose();
        }
      }}
    >
      <div className={"modal" + (props.wide ? " wide" : "")} role="dialog" aria-modal="true" ref={ref}>
        <h3>{props.title}</h3>
        {props.children}
        {props.actions && <div className="acts">{props.actions}</div>}
      </div>
    </div>
  );
}

/** Asks the user to type `expected` before running something dangerous. */
export function TypedConfirm(props: {
  title: string;
  message: ReactNode;
  expected: string;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState("");
  const ok = text.trim() === props.expected;
  return (
    <Modal
      title={props.title}
      onClose={props.onCancel}
      actions={
        <>
          <button className="btn" onClick={props.onCancel}>
            Cancel
          </button>
          <button className="btn danger" disabled={!ok} onClick={props.onConfirm}>
            {props.confirmLabel}
          </button>
        </>
      }
    >
      <p>{props.message}</p>
      <p>
        Type <b className="mono">{props.expected}</b> to confirm.
      </p>
      <input
        className="input mono"
        autoFocus
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === "Enter" && ok && props.onConfirm()}
        aria-label="Confirmation text"
      />
    </Modal>
  );
}

/** A button in the toast, e.g. Undo after a delete. The toast stays up longer when it has one. */
export interface ToastAction {
  label: string;
  run: () => void;
}
export type Toast = (msg: string, action?: ToastAction) => void;

const ToastCtx = createContext<Toast>(() => {});

export function ToastProvider({ children }: { children: ReactNode }) {
  const [msg, setMsg] = useState<{ text: string; action?: ToastAction } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const show = useCallback<Toast>((text, action) => {
    setMsg({ text, action });
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setMsg(null), action ? 6000 : 2800);
  }, []);
  return (
    <ToastCtx.Provider value={show}>
      {children}
      {msg && (
        <div className="toast" role="status">
          {msg.text}
          {msg.action && (
            <button
              className="toast-action"
              onClick={() => {
                const run = msg.action!.run;
                clearTimeout(timer.current);
                setMsg(null);
                run();
              }}
            >
              {msg.action.label}
            </button>
          )}
        </div>
      )}
    </ToastCtx.Provider>
  );
}

export const useToast = () => useContext(ToastCtx);

export interface MenuItem {
  label: string;
  hint?: string;
  onClick?: () => void;
  separator?: boolean;
  disabled?: boolean;
}

export function ContextMenu(props: { x: number; y: number; items: MenuItem[]; onClose: () => void }) {
  useEffect(() => {
    const close = () => props.onClose();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && close();
    setTimeout(() => window.addEventListener("mousedown", close), 0);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [props]);
  const left = Math.min(props.x, window.innerWidth - 220);
  const top = Math.min(props.y, window.innerHeight - props.items.length * 28 - 16);
  return (
    <div className="menu" style={{ left, top }} onMouseDown={(e) => e.stopPropagation()} role="menu">
      {props.items.map((it, i) =>
        it.separator ? (
          <hr key={i} />
        ) : (
          <button
            key={i}
            role="menuitem"
            disabled={it.disabled}
            onClick={() => {
              props.onClose();
              it.onClick?.();
            }}
          >
            {it.label}
            {it.hint && <small>{it.hint}</small>}
          </button>
        ),
      )}
    </div>
  );
}

export interface PaletteCommand {
  id: string;
  label: string;
  hint?: string;
  run: () => void;
}

export function CommandPalette(props: { commands: PaletteCommand[]; onClose: () => void; placeholder?: string }) {
  const [q, setQ] = useState("");
  const [idx, setIdx] = useState(0);
  const needle = q.toLowerCase();
  const hits = props.commands.filter((c) => c.label.toLowerCase().includes(needle));
  const run = (c: PaletteCommand | undefined) => {
    if (!c) return;
    props.onClose();
    c.run();
  };
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && props.onClose()}>
      <div className="palette" role="dialog" aria-label="Command palette">
        <input
          autoFocus
          placeholder={props.placeholder ?? "Type a command or table name…"}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setIdx(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setIdx((i) => Math.min(hits.length - 1, i + 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setIdx((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter") run(hits[idx]);
            else if (e.key === "Escape") props.onClose();
          }}
        />
        <ul role="listbox">
          {hits.slice(0, 60).map((c, i) => (
            <li key={c.id} className={i === idx ? "on" : ""} onMouseEnter={() => setIdx(i)} onClick={() => run(c)} role="option" aria-selected={i === idx}>
              {c.label}
              {c.hint && <small>{c.hint}</small>}
            </li>
          ))}
          {hits.length === 0 && <li className="faint">No matches</li>}
        </ul>
      </div>
    </div>
  );
}

/**
 * Round engine badge: the engine's brand mark on its brand colour, or the two-letter
 * fallback (demo, data files, unknown engines). `name`/`badge` cover engines that aren't
 * DriverIds yet, like the backlog entries in the new-connection picker.
 */
export function EngineBadge({ driver, demo, large, small, name, badge, dim }: {
  driver: string;
  demo?: boolean;
  large?: boolean;
  /** Header size (16px), e.g. next to a group's name. */
  small?: boolean;
  name?: string;
  badge?: string;
  dim?: boolean;
}) {
  const e = ENGINE[(demo ? "demo" : driver) as keyof typeof ENGINE];
  const label = name ?? e?.name ?? driver;
  const brand = demo ? undefined : BRAND_ICONS[driver];
  const cls = "engine" + (large ? " lg" : "") + (small ? " xs" : "") + (brand ? " brand" : "") + (dim ? " dim" : "");
  if (brand) {
    return (
      <span className={cls} title={label} aria-label={label} role="img" style={{ background: brand.bg, color: brand.fg }}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d={brand.path} fill="currentColor" />
        </svg>
      </span>
    );
  }
  return (
    <span className={cls} title={label}>
      {badge ?? e?.badge ?? driver.slice(0, 2)}
    </span>
  );
}

export function EnvTag({ env }: { env: Env }) {
  return (
    <span className={"envtag " + env} style={{ ["--envc" as string]: ENV_VAR[env] }}>
      {env}
    </span>
  );
}

/** Highlights `needle` occurrences in `text` (case-insensitive). */
export function Highlight({ text, needle, fuzzy }: { text: string; needle: string; fuzzy?: boolean }) {
  if (!needle) return <>{text}</>;
  if (fuzzy) {
    const hit = fuzzyMatch(text, needle);
    if (!hit) return <>{text}</>;
    return <>{markRuns(text, hit).map(([s, on], i) => (on ? <mark key={i}>{s}</mark> : s))}</>;
  }
  const lower = text.toLowerCase();
  const n = needle.toLowerCase();
  const out: ReactNode[] = [];
  let i = 0;
  for (;;) {
    const j = lower.indexOf(n, i);
    if (j < 0) break;
    if (j > i) out.push(text.slice(i, j));
    out.push(<mark key={j}>{text.slice(j, j + n.length)}</mark>);
    i = j + n.length;
  }
  out.push(text.slice(i));
  return <>{out}</>;
}

/**
 * A "New …" button that turns into a name field in place: Enter or the ✓ creates, Esc or ✕
 * cancels. Used where a native prompt() used to ask for a name.
 */
export function InlineCreate(props: { label: string; placeholder: string; initial?: string; ariaLabel: string; onCreate: (name: string) => void | Promise<void>; title?: string }) {
  const [text, setText] = useState<string | null>(null);
  if (text === null) {
    return (
      <button type="button" className="btn" title={props.title} onClick={() => setText(props.initial ?? "")}>
        {props.label}
      </button>
    );
  }
  const create = () => {
    const name = text.trim();
    setText(null);
    if (name) void props.onCreate(name);
  };
  return (
    <span className="inline-create">
      <input
        className="input"
        autoFocus
        value={text}
        placeholder={props.placeholder}
        aria-label={props.ariaLabel}
        onFocus={(e) => e.currentTarget.select()}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            create();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            setText(null);
          }
        }}
      />
      <button type="button" className="btn icon" onClick={create} disabled={!text.trim()} aria-label="Create" title="Create (Enter)">
        ✓
      </button>
      <button type="button" className="btn icon ghost" onClick={() => setText(null)} aria-label="Cancel" title="Cancel (Esc)">
        ✕
      </button>
    </span>
  );
}
