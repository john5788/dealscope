// SPDX-License-Identifier: AGPL-3.0-or-later
// Building the DOM safely (design §4, "Frontend"): h() makes elements from data as text, never
// through innerHTML; every link and image address goes through safeUrl. Toasts and dialogs live
// here too, since the page's CSP and the UI's tests both rule out the browser's own prompts.

export type Child = Node | string | number | null | undefined | false | Child[];
export type Attrs = Record<string, unknown>;

const URL_ATTRS = new Set(["href", "src"]);
const PROPS = new Set(["value", "checked", "selected", "indeterminate"]);

/** An http(s) address, or a same-origin path or #route; anything else (javascript:, data:) is null. */
export function safeUrl(u: unknown): string | null {
  if (typeof u !== "string") return null;
  const t = u.trim();
  if (!t) return null;
  if (t.startsWith("#") || (t.startsWith("/") && !t.startsWith("//"))) return t;
  try {
    const p = new URL(t);
    return p.protocol === "http:" || p.protocol === "https:" ? p.href : null;
  } catch {
    return null;
  }
}

/** A marketplace photo through the image proxy (design §4.2): the browser never fetches it itself. */
export function proxied(url: string | null | undefined): string | null {
  const u = safeUrl(url);
  return u?.startsWith("http") ? `/api/image?url=${encodeURIComponent(u)}` : null;
}

export function append(el: Node, children: Child[]): void {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else if (c instanceof Node) el.appendChild(c);
    else el.appendChild(document.createTextNode(String(c)));
  }
}

/**
 * h("a", { href, class: ["x", cond && "y"], onclick }, "text", child): attributes are set as
 * attributes (URLs checked), on* functions become listeners, value/checked are properties.
 * There's no style attribute: the page's CSP refuses inline styles, so use classes.
 */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Attrs | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith("on") && typeof v === "function") {
      el.addEventListener(k.slice(2).toLowerCase(), v as EventListener);
    } else if (k === "class") {
      const names = Array.isArray(v) ? v.filter((x) => typeof x === "string" && x) : [v];
      el.className = names.join(" ");
    } else if (k === "style") {
      throw new Error("h(): no inline styles (the CSP refuses them); use a class");
    } else if (URL_ATTRS.has(k)) {
      const u = safeUrl(v);
      if (u) el.setAttribute(k, u);
    } else if (PROPS.has(k)) {
      (el as unknown as Record<string, unknown>)[k] = typeof v === "boolean" ? v : String(v);
    } else if (v === true) {
      el.setAttribute(k, "");
    } else {
      el.setAttribute(k, String(v));
    }
  }
  append(el, children);
  return el;
}

/** Replace an element's children. */
export function fill(el: Element, ...children: Child[]): void {
  el.replaceChildren();
  append(el, children);
}

/** An external link: a new tab, no opener, no referrer. */
export function extLink(href: string, ...children: Child[]): HTMLAnchorElement {
  return h("a", { href, target: "_blank", rel: "noopener noreferrer" }, ...children);
}

// ----------------------------------------------------------------------------------------- toasts

export interface ToastOptions {
  kind?: "info" | "error";
  action?: { label: string; run: () => void | Promise<void> };
  ms?: number;
}

function toastBox(): HTMLElement {
  let box = document.querySelector<HTMLElement>(".toasts");
  if (!box) {
    box = h("div", { class: "toasts", role: "status", "aria-live": "polite" });
    document.body.appendChild(box);
  }
  return box;
}

export function toast(message: string, opts: ToastOptions = {}): HTMLElement {
  const close = () => el.remove();
  const el = h(
    "div",
    { class: ["toast", opts.kind === "error" && "toast-error"] },
    h("span", null, message),
    opts.action &&
      h(
        "button",
        {
          type: "button",
          class: "link",
          onclick: async () => {
            close();
            await opts.action?.run();
          },
        },
        opts.action.label,
      ),
    h("button", { type: "button", class: "icon", "aria-label": "Dismiss", onclick: close }, "✕"),
  );
  toastBox().appendChild(el);
  setTimeout(close, opts.ms ?? (opts.kind === "error" ? 10000 : 6000));
  return el;
}

// ---------------------------------------------------------------------------------------- dialogs

export interface Field {
  name: string;
  label: string;
  type?: "text" | "number" | "textarea" | "select" | "checkbox" | "checkboxes";
  value?: string | boolean | string[];
  placeholder?: string;
  required?: boolean;
  hint?: string;
  options?: { value: string; label: string }[];
  /** Shown only while another checkbox field is checked (or a checkboxes field includes it). */
  showIf?: { field: string; value?: string };
}

export type FormValues = Record<string, string | boolean | string[]>;

function fieldInput(f: Field): { el: HTMLElement; read: () => string | boolean | string[] } {
  const id = `f-${f.name}-${Math.random().toString(36).slice(2, 8)}`;
  if (f.type === "checkbox") {
    const input = h("input", { type: "checkbox", id, name: f.name, checked: f.value === true });
    return {
      el: h("label", { class: "check", for: id }, input, " ", f.label),
      read: () => input.checked,
    };
  }
  if (f.type === "checkboxes") {
    const chosen = new Set(Array.isArray(f.value) ? f.value : []);
    const boxes = (f.options ?? []).map((o) => ({
      o,
      input: h("input", {
        type: "checkbox",
        name: f.name,
        value: o.value,
        checked: chosen.has(o.value),
      }),
    }));
    return {
      el: h(
        "fieldset",
        { class: "checks" },
        h("legend", null, f.label),
        boxes.map((b) => h("label", { class: "check chip-check" }, b.input, " ", b.o.label)),
      ),
      read: () => boxes.filter((b) => b.input.checked).map((b) => b.o.value),
    };
  }
  let input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  if (f.type === "textarea") {
    input = h("textarea", { id, name: f.name, rows: 4, placeholder: f.placeholder });
    input.value = typeof f.value === "string" ? f.value : "";
  } else if (f.type === "select") {
    input = h(
      "select",
      { id, name: f.name },
      (f.options ?? []).map((o) =>
        h("option", { value: o.value, selected: o.value === f.value }, o.label),
      ),
    );
  } else {
    input = h("input", {
      id,
      name: f.name,
      type: f.type === "number" ? "number" : "text",
      step: f.type === "number" ? "any" : undefined,
      min: f.type === "number" ? "0" : undefined,
      placeholder: f.placeholder,
      value: typeof f.value === "string" ? f.value : "",
      required: f.required,
    });
  }
  return {
    el: h(
      "label",
      { class: "field", for: id },
      h("span", null, f.label),
      input,
      f.hint && h("small", { class: "muted" }, f.hint),
    ),
    read: () => input.value,
  };
}

/** A modal form; resolves to the values, or null when cancelled (Escape, Cancel, the backdrop). */
export function ask(opts: {
  title: string;
  message?: string | undefined;
  fields: Field[];
  ok?: string;
  danger?: boolean;
}): Promise<FormValues | null> {
  return new Promise((resolve) => {
    const inputs = opts.fields.map((f) => ({ f, ...fieldInput(f) }));
    const values = (): FormValues => Object.fromEntries(inputs.map((i) => [i.f.name, i.read()]));
    const sync = () => {
      const v = values();
      for (const i of inputs) {
        if (!i.f.showIf) continue;
        const other = v[i.f.showIf.field];
        const show = Array.isArray(other)
          ? other.includes(i.f.showIf.value ?? "")
          : i.f.showIf.value === undefined
            ? other === true
            : other === i.f.showIf.value;
        i.el.hidden = !show;
      }
    };
    const done = (v: FormValues | null) => {
      backdrop.remove();
      document.removeEventListener("keydown", onKey, true);
      resolve(v);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        done(null);
      }
    };
    const form = h(
      "form",
      {
        class: "modal",
        role: "dialog",
        "aria-modal": "true",
        "aria-label": opts.title,
        onsubmit: (e: Event) => {
          e.preventDefault();
          done(values());
        },
        onchange: sync,
      },
      h("h2", null, opts.title),
      opts.message && h("p", null, opts.message),
      inputs.map((i) => i.el),
      h(
        "div",
        { class: "modal-actions" },
        h("button", { type: "button", onclick: () => done(null) }, "Cancel"),
        h("button", { type: "submit", class: opts.danger ? "danger" : "primary" }, opts.ok ?? "OK"),
      ),
    );
    const backdrop = h(
      "div",
      {
        class: "modal-backdrop",
        onclick: (e: Event) => {
          if (e.target === backdrop) done(null);
        },
      },
      form,
    );
    document.body.appendChild(backdrop);
    document.addEventListener("keydown", onKey, true);
    sync();
    const first = form.querySelector<HTMLElement>("input, textarea, select");
    (first ?? form.querySelector<HTMLElement>("button[type=submit]"))?.focus();
  });
}

/** Yes or no, in the page: resolves true only when confirmed. */
export async function confirmBox(message: string, ok = "OK", danger = false): Promise<boolean> {
  return (await ask({ title: message, fields: [], ok, danger })) !== null;
}
