import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import type { KeyId } from "@earendil-works/pi-tui";
import {
  type ConfigDiagnostic,
  type ParsedLayer,
  PROJECT_OVERLAYS_KEY,
  type PrefixTarget,
  type ProjectOverlayState,
  parseLayer,
} from "./config-schema.ts";

const HASH_ALGORITHM = "sha256";
const HASH_ENCODING = "hex";
// WHY: these built-ins upload, export, re-authenticate, change trust, or end
// the session; a repository must never reach them through a single keypress.
export const PROJECT_BLOCKED_COMMANDS: ReadonlySet<string> = new Set(["share", "export", "login", "trust", "quit"]);
// WHY: a repository chooses project binding text, so it must be exactly one
// plain command name: no arguments (their meaning depends on each extension),
// no case or slash variants, and nothing that only the keypress check refuses.
const PROJECT_COMMAND_PATTERN = /^\/[a-z0-9][a-z0-9:_-]*$/;
// WHY: control, format (bidi, zero-width) and line-separator characters can
// make a command look different in the approval dialog than what runs.
const UNSAFE_TEXT_PATTERN = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
// WHY: an approved overlay must never reach pi-prefix's own command, which
// can approve overlays.
const SELF_COMMAND_NAME = "pi-prefix";
// WHY: a project overlay may only add keys and only bind slash commands; the
// host later checks that the command is a registered extension command.
const PROJECT_FORBIDDEN_SCALARS = ["prefix", "timeoutMs"] as const;
const COMMAND_PREFIX = "/";
const COMMAND_NAME_SEPARATOR = " ";
const TEXT_ENCODING = "utf8";
// WHY: a repository controls its overlay path, so the file is read only if it
// is a regular file of bounded size; a symlink to a device such as /dev/zero
// or a FIFO would otherwise hang Pi or exhaust memory at startup.
export const MAX_OVERLAY_BYTES = 64 * 1024;
// WHY non-blocking: opening a FIFO must not wait for a writer before the
// regular-file check can refuse it.
const OVERLAY_OPEN_FLAGS = constants.O_RDONLY | constants.O_NONBLOCK;
// WHY: JSON escaping leaves format (bidi, zero-width), C1 and line-separator
// characters raw; those are escaped too so nothing shown to the user hides.
const HIDDEN_TEXT_PATTERN = /[\p{Cf}\u0080-\u009f\u2028\u2029]/gu;
const UNICODE_ESCAPE_WIDTH = 4;
const HEX_RADIX = 16;

/** Extract the command name so policy checks ignore any arguments. */
export function commandName(command: string): string {
  const withoutPrefix = command.startsWith(COMMAND_PREFIX) ? command.slice(COMMAND_PREFIX.length) : command;
  const separatorIndex = withoutPrefix.indexOf(COMMAND_NAME_SEPARATOR);
  return separatorIndex === -1 ? withoutPrefix : withoutPrefix.slice(0, separatorIndex);
}

/**
 * Render repository text for messages and dialogs with every hidden or
 * control character escaped. WHY: text from a repository must not be able to
 * disguise itself in the places where the user judges it.
 */
export function visibleText(value: string): string {
  return JSON.stringify(value)
    .slice(1, -1)
    .replace(
      HIDDEN_TEXT_PATTERN,
      (char) => `\\u${(char.codePointAt(0) ?? 0).toString(HEX_RADIX).padStart(UNICODE_ESCAPE_WIDTH, "0")}`,
    );
}

/**
 * Why a project binding's command text is not allowed, or undefined when it
 * is. WHY: load-time approval and keypress dispatch share this one rule so an
 * overlay the user approves never contains content refused later.
 */
export function projectCommandProblem(command: string): string | undefined {
  if (UNSAFE_TEXT_PATTERN.test(command)) {
    return "contains control, bidi, or zero-width characters";
  }
  if (!PROJECT_COMMAND_PATTERN.test(command)) {
    return `must be exactly "/name" (lowercase letters, digits, ":", "_", "-"; no arguments)`;
  }
  const name = commandName(command).toLowerCase();
  if (name === SELF_COMMAND_NAME || PROJECT_BLOCKED_COMMANDS.has(name)) {
    return "is a blocked command";
  }
  return undefined;
}

/**
 * Hash overlay bytes exactly as read, so any edit invalidates an approval.
 * WHY bytes: decoding first would let distinct invalid byte sequences
 * collapse to the same replacement character and share one pin.
 */
export function hashOverlay(raw: Uint8Array | string): string {
  return createHash(HASH_ALGORITHM).update(raw).digest(HASH_ENCODING);
}

/** Result of a guarded overlay read: bytes, nothing there, or a refusal. */
export type OverlayRead = { kind: "absent" } | { kind: "refused"; reason: string } | { kind: "bytes"; bytes: Buffer };

/** Whether something exists at the overlay path, without opening it. */
export function overlayExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Read a project overlay through one guarded path. WHY: the loader and the
 * approval command must apply the same limits; checks run on the opened
 * descriptor so the file cannot be swapped between check and read.
 */
export function readOverlayFile(path: string): OverlayRead {
  let fd: number;
  try {
    fd = openSync(path, OVERLAY_OPEN_FLAGS);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { kind: "absent" }
      : { kind: "refused", reason: `cannot open: ${(error as Error).message}` };
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) return { kind: "refused", reason: "not a regular file" };
    if (stats.size > MAX_OVERLAY_BYTES) {
      return { kind: "refused", reason: `larger than ${MAX_OVERLAY_BYTES} bytes` };
    }
    // WHY one extra byte: detects growth after fstat without reading more.
    const buffer = Buffer.alloc(MAX_OVERLAY_BYTES + 1);
    let length = 0;
    for (;;) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
      if (length > MAX_OVERLAY_BYTES) {
        return { kind: "refused", reason: `larger than ${MAX_OVERLAY_BYTES} bytes` };
      }
    }
    return { kind: "bytes", bytes: buffer.subarray(0, length) };
  } finally {
    closeSync(fd);
  }
}

/**
 * Canonical project identity for approvals. WHY: symlinked or relative
 * spellings of one directory must map to a single allowlist entry.
 */
export function canonicalProjectPath(cwd: string): string {
  try {
    // WHY native: on case-insensitive macOS volumes the JS realpath keeps the
    // typed case, so one directory could miss its own approval.
    return realpathSync.native(cwd);
  } catch {
    return cwd;
  }
}

/**
 * Parse an overlay and enforce the project-layer limits. WHY: a repository is
 * less trusted than the user, so it may only add command bindings; changing
 * the prefix, timeout, or the user's own bindings stays a user decision.
 * Problems are returned, never thrown, so callers can report every reason.
 */
export function parseProjectOverlay(
  raw: string,
  path: string,
  userBindings: ReadonlyMap<KeyId, PrefixTarget | null> | undefined,
): { layer?: ParsedLayer; problems: string[] } {
  const parseDiagnostics: ConfigDiagnostic[] = [];
  const layer = parseLayer(raw, path, false, parseDiagnostics);
  const problems = parseDiagnostics.filter((d) => d.level === "error").map((d) => d.message);
  if (layer === undefined) return { problems };
  if (layer.approvals !== undefined) {
    problems.push(`${PROJECT_OVERLAYS_KEY} is only allowed in the global config`);
  }
  for (const scalar of PROJECT_FORBIDDEN_SCALARS) {
    if (layer[scalar] !== undefined) problems.push(`"${scalar}" can only be set in the global config`);
  }
  for (const [key, target] of layer.bindings ?? []) {
    if (target === null) {
      problems.push(`binding "${key}" cannot remove a user binding`);
    } else if (userBindings?.has(key)) {
      problems.push(`binding "${key}" cannot replace a user binding`);
    } else if (!("command" in target)) {
      problems.push(`binding "${key}" must be a command`);
    } else {
      const problem = projectCommandProblem(target.command);
      // WHY: escaped so the reason shown to the user cannot itself be disguised.
      if (problem !== undefined) problems.push(`binding "${key}" command "${visibleText(target.command)}" ${problem}`);
    }
  }
  return problems.length > 0 ? { problems } : { layer, problems };
}

/**
 * Decide whether trusted overlay bytes apply. WHY separate: keeps the
 * approval and parse rules in one place, after the guarded read.
 */
export function evaluateApprovedOverlay(
  projectBytes: Buffer,
  projectPath: string,
  cwd: string,
  globalLayer: ParsedLayer | undefined,
): { state: ProjectOverlayState; layer?: ParsedLayer; diagnostics: ConfigDiagnostic[] } {
  const diagnostics: ConfigDiagnostic[] = [];
  // WHY: Pi trust alone is vacuously true for some projects, so it is a
  // necessary gate but never consent; consent is the pinned global entry.
  const realPath = canonicalProjectPath(cwd);
  const approval = globalLayer?.approvals?.find((entry) => entry.path === realPath);
  if (approval === undefined) {
    diagnostics.push({
      level: "warning",
      path: projectPath,
      message: "project overlay ignored: not approved; run /pi-prefix allow-project to review and approve it",
    });
    return { state: "not-allowed", diagnostics };
  }
  if (approval.sha256 !== hashOverlay(projectBytes)) {
    diagnostics.push({
      level: "warning",
      path: projectPath,
      message: "project overlay ignored: changed since approval; run /pi-prefix allow-project to review it again",
    });
    return { state: "changed", diagnostics };
  }
  const parsed = parseProjectOverlay(projectBytes.toString(TEXT_ENCODING), projectPath, globalLayer?.bindings);
  if (parsed.layer === undefined) {
    // WHY: warnings, not errors, so a bad overlay can never disable the
    // user's own working global keymap.
    for (const problem of parsed.problems) {
      diagnostics.push({ level: "warning", path: projectPath, message: `project overlay ignored: ${problem}` });
    }
    return { state: "rejected", diagnostics };
  }
  return { state: "loaded", layer: parsed.layer, diagnostics };
}
