/**
 * Declarative UI protocol for hosted plugins.
 * Plugins return pure JSON view descriptions; the host renders them with native UI primitives.
 * No HTML, script, or arbitrary URLs cross this boundary.
 */
export const HOSTED_DECLARATIVE_UI_VERSION = 1 as const;
export const HOSTED_DECLARATIVE_RENDER_ACTION = "ui.render" as const;

export type DeclarativeTone = "neutral" | "info" | "success" | "warning" | "danger";
export type DeclarativeButtonVariant = "primary" | "secondary" | "ghost" | "danger";

export type DeclarativeAction =
  | {
      kind: "invoke";
      label: string;
      action: string;
      input?: unknown;
      variant?: DeclarativeButtonVariant;
      confirm?: string;
      disabled?: boolean;
    }
  | {
      kind: "openPanel";
      label: string;
      panelKind: string;
      contentId: string;
      title?: string;
      variant?: DeclarativeButtonVariant;
    }
  | {
      kind: "sendMessage";
      label: string;
      text: string;
      variant?: DeclarativeButtonVariant;
    }
  | {
      kind: "fillComposer";
      label: string;
      text: string;
      variant?: DeclarativeButtonVariant;
    };

export interface DeclarativeFormOption {
  value: string;
  label: string;
}

export interface DeclarativeFormField {
  name: string;
  label: string;
  type: "text" | "textarea" | "number" | "select" | "checkbox";
  placeholder?: string;
  description?: string;
  required?: boolean;
  defaultValue?: string | number | boolean;
  options?: DeclarativeFormOption[];
}

export type DeclarativeUiNode =
  | {
      type: "stack";
      direction?: "vertical" | "horizontal";
      gap?: "sm" | "md" | "lg";
      align?: "start" | "center" | "end" | "stretch";
      wrap?: boolean;
      children: DeclarativeUiNode[];
    }
  | {
      type: "grid";
      columns?: 1 | 2 | 3;
      gap?: "sm" | "md" | "lg";
      children: DeclarativeUiNode[];
    }
  | {
      type: "card";
      title?: string;
      subtitle?: string;
      tone?: DeclarativeTone;
      actions?: DeclarativeAction[];
      children: DeclarativeUiNode[];
    }
  | { type: "heading"; level?: 1 | 2 | 3; text: string }
  | { type: "text"; text: string; muted?: boolean; tone?: DeclarativeTone; mono?: boolean }
  | { type: "markdown"; content: string }
  | { type: "badge"; text: string; tone?: DeclarativeTone }
  | {
      type: "kv";
      items: Array<{ label: string; value: string; mono?: boolean; tone?: DeclarativeTone }>;
    }
  | {
      type: "table";
      columns: Array<{ key: string; label: string }>;
      rows: Array<Record<string, string>>;
      emptyText?: string;
    }
  | { type: "code"; content: string; language?: string }
  | { type: "image"; src: string; alt?: string; caption?: string }
  | { type: "divider" }
  | { type: "empty"; title: string; description?: string; action?: DeclarativeAction }
  | { type: "actions"; items: DeclarativeAction[] }
  | {
      type: "form";
      id?: string;
      fields: DeclarativeFormField[];
      submitLabel: string;
      action: string;
      submitVariant?: DeclarativeButtonVariant;
    }
  | {
      type: "tabs";
      defaultTab?: string;
      tabs: Array<{ id: string; label: string; children: DeclarativeUiNode[] }>;
    };

export interface HostedDeclarativeView {
  $hosted: "declarative-view";
  version: 1;
  title?: string;
  subtitle?: string;
  badge?: { text: string; tone?: DeclarativeTone };
  headerActions?: DeclarativeAction[];
  body: DeclarativeUiNode[];
  footer?: string;
}

export interface HostedDeclarativeRenderInput {
  mount: {
    kind: "workspace" | "editor" | "tool";
    contentId?: string;
    title?: string;
    locale: "zh" | "en";
    theme: "light" | "dark";
  };
  tool?: {
    call: { toolName?: string; toolCallId?: string; text?: string };
    result?: { isError?: boolean; text?: string };
    running: boolean;
  };
}

const TONES = new Set<string>(["neutral", "info", "success", "warning", "danger"]);
const VARIANTS = new Set<string>(["primary", "secondary", "ghost", "danger"]);
const GAPS = new Set<string>(["sm", "md", "lg"]);
const FIELD_TYPES = new Set<string>(["text", "textarea", "number", "select", "checkbox"]);
const SAFE_DATA_IMAGE = /^data:image\/(?:png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/;
const SAFE_ASSET_IMAGE = /^\.\/dist\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:png|svg)$/;
const ACTION_NAME = /^[\w.-]{1,80}$/;

const MAX_NODES = 256;
const MAX_DEPTH = 12;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isString(value: unknown, max = 4000, nonEmpty = false): value is string {
  return typeof value === "string" && value.length <= max && (!nonEmpty || value.trim().length > 0);
}

function isTone(value: unknown): value is DeclarativeTone {
  return typeof value === "string" && TONES.has(value);
}

function isVariant(value: unknown): value is DeclarativeButtonVariant {
  return typeof value === "string" && VARIANTS.has(value);
}

export function isDeclarativeAction(value: unknown): value is DeclarativeAction {
  if (!isRecord(value) || !isString(value.label, 120, true)) return false;
  if (value.variant !== undefined && !isVariant(value.variant)) return false;
  switch (value.kind) {
    case "invoke":
      return typeof value.action === "string" && ACTION_NAME.test(value.action)
        && (value.confirm === undefined || isString(value.confirm, 500, true))
        && (value.disabled === undefined || typeof value.disabled === "boolean");
    case "openPanel":
      return isString(value.panelKind, 64, true)
        && isString(value.contentId, 200, true)
        && (value.title === undefined || isString(value.title, 160, true));
    case "sendMessage":
    case "fillComposer":
      return isString(value.text, 8000, true);
    default:
      return false;
  }
}

function isFormField(value: unknown): value is DeclarativeFormField {
  if (!isRecord(value) || !isString(value.name, 64, true) || !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(value.name)) return false;
  if (!isString(value.label, 120, true) || typeof value.type !== "string" || !FIELD_TYPES.has(value.type)) return false;
  if (value.placeholder !== undefined && !isString(value.placeholder, 200)) return false;
  if (value.description !== undefined && !isString(value.description, 400)) return false;
  if (value.required !== undefined && typeof value.required !== "boolean") return false;
  if (value.defaultValue !== undefined && !["string", "number", "boolean"].includes(typeof value.defaultValue)) return false;
  if (value.type === "select") {
    if (!Array.isArray(value.options) || value.options.length === 0 || value.options.length > 100) return false;
    return value.options.every(o => isRecord(o) && isString(o.value, 200) && isString(o.label, 200, true));
  }
  return value.options === undefined;
}

function isSafeImageSrc(src: unknown): src is string {
  if (typeof src !== "string" || src.length === 0) return false;
  if (SAFE_ASSET_IMAGE.test(src)) return !src.slice(2).split("/").some(part => part === "." || part === "..");
  return src.length <= 2 * 1024 * 1024 && SAFE_DATA_IMAGE.test(src);
}

function validateNode(value: unknown, depth: number, budget: { count: number }): boolean {
  if (depth > MAX_DEPTH || ++budget.count > MAX_NODES || !isRecord(value) || typeof value.type !== "string") return false;
  switch (value.type) {
    case "stack":
      return (value.direction === undefined || value.direction === "vertical" || value.direction === "horizontal")
        && (value.gap === undefined || (typeof value.gap === "string" && GAPS.has(value.gap)))
        && (value.align === undefined || ["start", "center", "end", "stretch"].includes(String(value.align)))
        && (value.wrap === undefined || typeof value.wrap === "boolean")
        && Array.isArray(value.children) && value.children.length <= 64
        && value.children.every(child => validateNode(child, depth + 1, budget));
    case "grid":
      return (value.columns === undefined || value.columns === 1 || value.columns === 2 || value.columns === 3)
        && (value.gap === undefined || (typeof value.gap === "string" && GAPS.has(value.gap)))
        && Array.isArray(value.children) && value.children.length <= 64
        && value.children.every(child => validateNode(child, depth + 1, budget));
    case "card":
      return (value.title === undefined || isString(value.title, 200))
        && (value.subtitle === undefined || isString(value.subtitle, 400))
        && (value.tone === undefined || isTone(value.tone))
        && (value.actions === undefined || (Array.isArray(value.actions) && value.actions.length <= 8 && value.actions.every(isDeclarativeAction)))
        && Array.isArray(value.children) && value.children.length <= 64
        && value.children.every(child => validateNode(child, depth + 1, budget));
    case "heading":
      return (value.level === undefined || value.level === 1 || value.level === 2 || value.level === 3)
        && isString(value.text, 300, true);
    case "text":
      return isString(value.text, 8000)
        && (value.muted === undefined || typeof value.muted === "boolean")
        && (value.tone === undefined || isTone(value.tone))
        && (value.mono === undefined || typeof value.mono === "boolean");
    case "markdown":
      return isString(value.content, 64_000);
    case "badge":
      return isString(value.text, 80, true) && (value.tone === undefined || isTone(value.tone));
    case "kv":
      return Array.isArray(value.items) && value.items.length <= 64
        && value.items.every(item => isRecord(item) && isString(item.label, 120, true) && isString(item.value, 2000)
          && (item.mono === undefined || typeof item.mono === "boolean")
          && (item.tone === undefined || isTone(item.tone)));
    case "table":
      return Array.isArray(value.columns) && value.columns.length >= 1 && value.columns.length <= 16
        && value.columns.every(col => isRecord(col) && isString(col.key, 64, true) && isString(col.label, 120, true))
        && Array.isArray(value.rows) && value.rows.length <= 200
        && value.rows.every(row => isRecord(row) && Object.values(row).every(cell => isString(cell, 1000)))
        && (value.emptyText === undefined || isString(value.emptyText, 200));
    case "code":
      return isString(value.content, 64_000) && (value.language === undefined || isString(value.language, 40));
    case "image":
      return isSafeImageSrc(value.src)
        && (value.alt === undefined || isString(value.alt, 200))
        && (value.caption === undefined || isString(value.caption, 400));
    case "divider":
      return true;
    case "empty":
      return isString(value.title, 200, true)
        && (value.description === undefined || isString(value.description, 500))
        && (value.action === undefined || isDeclarativeAction(value.action));
    case "actions":
      return Array.isArray(value.items) && value.items.length <= 12 && value.items.every(isDeclarativeAction);
    case "form":
      return (value.id === undefined || isString(value.id, 64, true))
        && Array.isArray(value.fields) && value.fields.length >= 1 && value.fields.length <= 32
        && value.fields.every(isFormField)
        && isString(value.submitLabel, 80, true)
        && typeof value.action === "string" && ACTION_NAME.test(value.action)
        && (value.submitVariant === undefined || isVariant(value.submitVariant));
    case "tabs":
      return (value.defaultTab === undefined || isString(value.defaultTab, 64, true))
        && Array.isArray(value.tabs) && value.tabs.length >= 1 && value.tabs.length <= 12
        && value.tabs.every(tab => isRecord(tab) && isString(tab.id, 64, true) && isString(tab.label, 80, true)
          && Array.isArray(tab.children) && tab.children.length <= 64
          && tab.children.every(child => validateNode(child, depth + 1, budget)));
    default:
      return false;
  }
}

export function isHostedDeclarativeView(value: unknown): value is HostedDeclarativeView {
  if (!isRecord(value)) return false;
  if (value.$hosted !== "declarative-view" || value.version !== HOSTED_DECLARATIVE_UI_VERSION) return false;
  if (value.title !== undefined && !isString(value.title, 200)) return false;
  if (value.subtitle !== undefined && !isString(value.subtitle, 400)) return false;
  if (value.badge !== undefined && (!isRecord(value.badge) || !isString(value.badge.text, 80, true) || (value.badge.tone !== undefined && !isTone(value.badge.tone)))) return false;
  if (value.headerActions !== undefined && (!Array.isArray(value.headerActions) || value.headerActions.length > 8 || !value.headerActions.every(isDeclarativeAction))) return false;
  if (value.footer !== undefined && !isString(value.footer, 500)) return false;
  if (!Array.isArray(value.body) || value.body.length > 64) return false;
  const budget = { count: 0 };
  return value.body.every(node => validateNode(node, 1, budget));
}
