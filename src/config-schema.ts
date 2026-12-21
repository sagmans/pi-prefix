import type { KeyId } from "@earendil-works/pi-tui";

export type PrefixTarget =
  | { action: string }
  | { command: string; submit: boolean }
  | { event: string; payload?: unknown };

export type ProjectOverlayApproval = {
  path: string;
  sha256: string;
};

export type PrefixConfigLayer = {
  $schema?: string;
  prefix?: string;
  timeoutMs?: number;
  bindings?: Record<string, PrefixTarget | null>;
  // WHY: consent for project overlays must live in a file the project cannot
  // write, so this key is accepted only in the global layer.
  projectOverlays?: { allow: ProjectOverlayApproval[] };
};

export type EffectivePrefixConfig = {
  prefix: KeyId;
  timeoutMs: number;
  bindings: ReadonlyMap<KeyId, PrefixTarget>;
  // WHY: dispatch applies stricter rules to keys that came from a project
  // overlay, so their origin must survive the merge.
  projectKeys: ReadonlySet<KeyId>;
};

export type ConfigDiagnostic = {
  level: "error" | "warning";
  path: string;
  message: string;
};

export type LoadConfigOptions = {
  agentDir: string;
  cwd: string;
  projectTrusted: boolean;
};

/**
 * Why the project overlay was or was not applied; drives the load-time notice
 * and the status command so users can see which opt-in step is missing.
 */
export type ProjectOverlayState = "absent" | "untrusted" | "not-allowed" | "changed" | "rejected" | "loaded";

export type LoadConfigResult = {
  config?: EffectivePrefixConfig;
  diagnostics: ConfigDiagnostic[];
  globalPath: string;
  projectPath: string;
  projectLoaded: boolean;
  projectState: ProjectOverlayState;
};

export type ParsedLayer = {
  prefix?: KeyId;
  timeoutMs?: number;
  bindings?: Map<KeyId, PrefixTarget | null>;
  approvals?: ProjectOverlayApproval[];
};

// WHY: pi-tui defines modifier order as ctrl, shift, alt, super; canonical
// ordering keeps equivalent spellings from becoming distinct map entries.
const MODIFIER_ORDER = ["ctrl", "shift", "alt", "super"] as const;
const MODIFIER_SET = new Set<string>(MODIFIER_ORDER);

// WHY: pi-tui accepts legacy aliases; canonicalizing them makes conflict
// comparison and binding lookup unambiguous.
const KEY_ALIASES: Record<string, string> = {
  esc: "escape",
  return: "enter",
};

const SPECIAL_KEYS = new Set([
  "escape",
  "enter",
  "tab",
  "space",
  "backspace",
  "delete",
  "insert",
  "clear",
  "home",
  "end",
  "pageUp",
  "pageDown",
  "up",
  "down",
  "left",
  "right",
  ...Array.from({ length: 12 }, (_, index) => `f${index + 1}`),
]);

const SYMBOL_KEYS = new Set("`-=[]\\;',./!@#$%^&*()_+|~{}:<>?".split(""));
const LAYER_TOP_LEVEL_KEYS = new Set(["$schema", "prefix", "timeoutMs", "bindings", "projectOverlays"]);
export const PROJECT_OVERLAYS_KEY = "projectOverlays";
const PROJECT_OVERLAY_ALLOW_KEY = "allow";
const APPROVAL_KEYS = new Set(["path", "sha256"]);
// WHY: the approval pins exact overlay bytes; a lowercase hex digest is the
// one canonical spelling so comparison is a plain string match.
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const TARGET_KEYS = ["action", "command", "event"] as const;
// WHY: submit belongs to command targets and payload to event targets; both
// must pass the unknown-property guard before kind-specific validation.
const TARGET_PROPERTIES = [...TARGET_KEYS, "submit", "payload"] as const;
const ESCAPE_KEY = "escape";

function isLetter(value: string): boolean {
  return value.length === 1 && value >= "a" && value <= "z";
}

function isDigit(value: string): boolean {
  return value.length === 1 && value >= "0" && value <= "9";
}

function isUpperLetter(value: string): boolean {
  return value.length === 1 && value >= "A" && value <= "Z";
}

function resolveBaseKey(rawKey: string, modifierSet: Set<string>): string | undefined {
  if (isUpperLetter(rawKey)) {
    modifierSet.add("shift");
    return rawKey.toLowerCase();
  }
  if (isLetter(rawKey) || isDigit(rawKey)) {
    return rawKey;
  }
  if (Object.hasOwn(KEY_ALIASES, rawKey)) {
    // WHY: an own-property check keeps inherited names such as "__proto__"
    // or "constructor" from resolving to Object internals, which would reach
    // pi-tui's key matcher as a non-string and break editor input.
    return KEY_ALIASES[rawKey];
  }
  if (SPECIAL_KEYS.has(rawKey) || SYMBOL_KEYS.has(rawKey)) {
    return rawKey;
  }
  return undefined;
}

/** Normalize a user key spelling into pi-tui canonical modifier order. */
export function normalizeKeyId(value: string): KeyId | undefined {
  if (typeof value !== "string" || value.length === 0) {
    return undefined;
  }
  if (value === "+") {
    // WHY: "+" is a valid symbol key whose spelling collides with the
    // modifier separator; handle it before splitting.
    return "+" as KeyId;
  }
  const parts = value.split("+");
  // WHY: empty segments mean malformed ids like "ctrl++x".
  if (parts.some((part) => part.length === 0)) {
    return undefined;
  }
  const rawKey = parts[parts.length - 1];
  const rawModifiers = parts.slice(0, -1);
  if (rawModifiers.some((modifier) => !MODIFIER_SET.has(modifier))) {
    return undefined;
  }
  const modifierSet = new Set(rawModifiers);
  // WHY: duplicate modifiers like "ctrl+ctrl+x" must not silently collapse.
  if (modifierSet.size !== rawModifiers.length) {
    return undefined;
  }
  const key = resolveBaseKey(rawKey, modifierSet);
  if (key === undefined) {
    return undefined;
  }
  const ordered = MODIFIER_ORDER.filter((modifier) => modifierSet.has(modifier));
  return (ordered.length > 0 ? `${ordered.join("+")}+${key}` : key) as KeyId;
}

type ParsedTarget = PrefixTarget | null;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateTypedTarget(
  kind: (typeof TARGET_KEYS)[number],
  record: Record<string, unknown>,
  keyLabel: string,
  path: string,
  diagnostics: ConfigDiagnostic[],
): PrefixTarget | undefined {
  if (kind === "action") {
    if (typeof record.action !== "string" || record.action.length === 0) {
      diagnostics.push({ level: "error", path, message: `binding "${keyLabel}" action must be a non-empty string` });
      return undefined;
    }
    return { action: record.action };
  }
  if (kind === "command") {
    if (typeof record.command !== "string" || !record.command.startsWith("/")) {
      diagnostics.push({ level: "error", path, message: `binding "${keyLabel}" command must start with "/"` });
      return undefined;
    }
    if (typeof record.submit !== "boolean") {
      diagnostics.push({ level: "error", path, message: `binding "${keyLabel}" submit must be a boolean` });
      return undefined;
    }
    return { command: record.command, submit: record.submit };
  }
  if (typeof record.event !== "string" || record.event.length === 0) {
    diagnostics.push({ level: "error", path, message: `binding "${keyLabel}" event must be a non-empty string` });
    return undefined;
  }
  if (record.payload !== undefined && typeof record.payload !== "object") {
    diagnostics.push({ level: "error", path, message: `binding "${keyLabel}" payload must be an object` });
    return undefined;
  }
  return record.payload !== undefined ? { event: record.event, payload: record.payload } : { event: record.event };
}

function validateTarget(
  value: unknown,
  keyLabel: string,
  path: string,
  diagnostics: ConfigDiagnostic[],
): ParsedTarget | undefined {
  if (value === null) {
    return null;
  }
  if (!isPlainRecord(value)) {
    diagnostics.push({ level: "error", path, message: `binding "${keyLabel}" must be an object or null` });
    return undefined;
  }
  for (const property of Object.keys(value)) {
    if (!(TARGET_PROPERTIES as readonly string[]).includes(property)) {
      diagnostics.push({ level: "error", path, message: `binding "${keyLabel}" has unknown property "${property}"` });
      return undefined;
    }
  }
  const present = TARGET_KEYS.filter((kind) => value[kind] !== undefined);
  if (present.length !== 1) {
    diagnostics.push({
      level: "error",
      path,
      message: `binding "${keyLabel}" must contain exactly one of action, command, or event`,
    });
    return undefined;
  }
  const kind = present[0];
  if (value.payload !== undefined && kind !== "event") {
    // WHY: payload is only meaningful for event targets; elsewhere it hides
    // configuration mistakes.
    diagnostics.push({
      level: "error",
      path,
      message: `binding "${keyLabel}" payload is only allowed with event targets`,
    });
    return undefined;
  }
  return validateTypedTarget(kind, value, keyLabel, path, diagnostics);
}

function parseApprovals(
  value: unknown,
  path: string,
  diagnostics: ConfigDiagnostic[],
): ProjectOverlayApproval[] | undefined {
  if (
    !isPlainRecord(value) ||
    Object.keys(value).some((key) => key !== PROJECT_OVERLAY_ALLOW_KEY) ||
    !Array.isArray(value[PROJECT_OVERLAY_ALLOW_KEY])
  ) {
    diagnostics.push({ level: "error", path, message: `${PROJECT_OVERLAYS_KEY} must be { "allow": [...] }` });
    return undefined;
  }
  const approvals: ProjectOverlayApproval[] = [];
  for (const entry of value[PROJECT_OVERLAY_ALLOW_KEY] as unknown[]) {
    // WHY: relative paths or globs would let one approval cover directories
    // the user never inspected.
    if (
      !isPlainRecord(entry) ||
      Object.keys(entry).some((key) => !APPROVAL_KEYS.has(key)) ||
      typeof entry.path !== "string" ||
      !entry.path.startsWith("/") ||
      typeof entry.sha256 !== "string" ||
      !SHA256_PATTERN.test(entry.sha256)
    ) {
      diagnostics.push({
        level: "error",
        path,
        message: `${PROJECT_OVERLAYS_KEY}.allow entries need an absolute "path" and a lowercase hex "sha256"`,
      });
      return undefined;
    }
    approvals.push({ path: entry.path, sha256: entry.sha256 });
  }
  return approvals;
}

function parseLayerObject(
  raw: string,
  path: string,
  diagnostics: ConfigDiagnostic[],
): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    diagnostics.push({ level: "error", path, message: `invalid JSON: ${(error as Error).message}` });
    return undefined;
  }
  if (!isPlainRecord(parsed)) {
    diagnostics.push({ level: "error", path, message: "configuration must be a JSON object" });
    return undefined;
  }
  for (const property of Object.keys(parsed)) {
    if (!LAYER_TOP_LEVEL_KEYS.has(property)) {
      diagnostics.push({ level: "error", path, message: `unknown property "${property}"` });
      return undefined;
    }
  }
  return parsed;
}

function parseBindingsRecord(
  rawBindings: unknown,
  path: string,
  diagnostics: ConfigDiagnostic[],
): Map<KeyId, PrefixTarget | null> | undefined {
  if (!isPlainRecord(rawBindings)) {
    diagnostics.push({ level: "error", path, message: "bindings must be an object" });
    return undefined;
  }
  const bindings = new Map<KeyId, PrefixTarget | null>();
  for (const [rawKey, rawTarget] of Object.entries(rawBindings)) {
    const normalizedKey = normalizeKeyId(rawKey);
    if (normalizedKey === undefined) {
      diagnostics.push({ level: "error", path, message: `binding key "${rawKey}" is not a valid key id` });
      return undefined;
    }
    if (normalizedKey === ESCAPE_KEY) {
      // WHY: escape is reserved for canceling prefix mode; warn instead of
      // failing so a single bad binding never disables the whole map.
      diagnostics.push({
        level: "warning",
        path,
        message: 'binding "escape" can never dispatch; escape cancels prefix mode',
      });
    }
    const target = validateTarget(rawTarget, rawKey, path, diagnostics);
    if (target === undefined) {
      return undefined;
    }
    bindings.set(normalizedKey, target);
  }
  return bindings;
}

function parseApprovalsField(
  record: Record<string, unknown>,
  path: string,
  isDefaults: boolean,
  diagnostics: ConfigDiagnostic[],
  layer: ParsedLayer,
): boolean {
  if (record[PROJECT_OVERLAYS_KEY] === undefined) return true;
  if (isDefaults) {
    diagnostics.push({ level: "error", path, message: `defaults must not ship ${PROJECT_OVERLAYS_KEY}` });
    return false;
  }
  const approvals = parseApprovals(record[PROJECT_OVERLAYS_KEY], path, diagnostics);
  if (approvals === undefined) return false;
  layer.approvals = approvals;
  return true;
}

function parseTimeoutField(
  record: Record<string, unknown>,
  path: string,
  diagnostics: ConfigDiagnostic[],
  layer: ParsedLayer,
): boolean {
  if (record.timeoutMs === undefined) return true;
  const timeout = record.timeoutMs;
  // WHY: any positive integer is accepted by design; the guard only rejects
  // values a timer cannot schedule meaningfully.
  if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout <= 0) {
    diagnostics.push({
      level: "error",
      path,
      message: `timeoutMs must be a positive integer, got ${String(timeout)}`,
    });
    return false;
  }
  layer.timeoutMs = timeout;
  return true;
}

/** Parse and validate one JSON config layer into canonical key targets. */
export function parseLayer(
  raw: string,
  path: string,
  isDefaults: boolean,
  diagnostics: ConfigDiagnostic[],
): ParsedLayer | undefined {
  const record = parseLayerObject(raw, path, diagnostics);
  if (record === undefined) return undefined;
  const layer: ParsedLayer = {};
  if (!parseApprovalsField(record, path, isDefaults, diagnostics, layer)) return undefined;
  if (record.prefix !== undefined) {
    const normalized = normalizeKeyId(record.prefix as string);
    if (normalized === undefined) {
      diagnostics.push({ level: "error", path, message: `prefix "${String(record.prefix)}" is not a valid key id` });
      return undefined;
    }
    layer.prefix = normalized;
  }
  if (!parseTimeoutField(record, path, diagnostics, layer)) return undefined;
  if (record.bindings !== undefined) {
    const bindings = parseBindingsRecord(record.bindings, path, diagnostics);
    if (bindings === undefined) return undefined;
    layer.bindings = bindings;
  }
  if (isDefaults && (layer.prefix !== undefined || layer.bindings !== undefined)) {
    // WHY: shipped defaults must stay neutral; a packaged default keymap would
    // surprise users on first install.
    diagnostics.push({ level: "error", path, message: "defaults must not ship a prefix or bindings" });
    return undefined;
  }
  return layer;
}
