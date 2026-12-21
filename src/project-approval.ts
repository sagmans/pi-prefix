import { randomBytes } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readUserBindings } from "./config.ts";
import type { ProjectOverlayApproval } from "./config-schema.ts";
import {
  canonicalProjectPath,
  commandName,
  hashOverlay,
  parseProjectOverlay,
  readOverlayFile,
  visibleText,
} from "./overlay-policy.ts";

// WHY: Pi's confirm lists Yes first, so a stray Enter or type-ahead would
// approve; a select with No first makes the safe answer the default.
const APPROVE_DECLINE_OPTION = "No";
const APPROVE_ACCEPT_OPTION = "Yes, approve";
// WHY: only a person at the terminal may consent; RPC clients could answer
// the dialog automatically, and print modes have no one to ask.
const INTERACTIVE_MODE = "tui";
const UNREGISTERED_COMMAND_NOTE = "not a registered extension command; will be refused";
const JSON_INDENT = 2;
const TEXT_ENCODING = "utf8";
// WHY: write-then-rename keeps the user's global config whole if Pi exits
// mid-write; a random name opened exclusively cannot be pre-created or
// symlinked by someone else.
const TEMP_SUFFIX = ".tmp";
const TEMP_RANDOM_BYTES = 8;
const TEMP_RANDOM_ENCODING = "hex";
const EXCLUSIVE_CREATE_FLAG = "wx";
// WHY: the global config is the trust anchor; a new file is private, and an
// existing file keeps the permissions its owner chose.
const NEW_CONFIG_MODE = 0o600;
const PERMISSION_BITS = 0o777;
const DIRECTORY_OPEN_FLAG = "r";

// WHY: injected so the dialog can name each command's owning extension
// without this module depending on the host command registry.
export type CommandLookup = (name: string) => { description?: string; path?: string } | undefined;

type ApprovalCandidate = {
  targetPath: string;
  beforeText: string | undefined;
  globalConfig: Record<string, unknown>;
  bindings: ReadonlyMap<string, unknown>;
  approval: ProjectOverlayApproval;
};

/**
 * Replace the global config atomically. WHY: approvals live in this file, so
 * a crash must not truncate it and a rewrite must not widen its permissions.
 */
function writeGlobalConfig(targetPath: string, text: string): void {
  let mode = NEW_CONFIG_MODE;
  try {
    mode = statSync(targetPath).mode & PERMISSION_BITS;
  } catch {
    // WHY: a missing file is the first approval; keep the private default.
  }
  const directory = dirname(targetPath);
  const tempPath = join(
    directory,
    `${basename(targetPath)}.${randomBytes(TEMP_RANDOM_BYTES).toString(TEMP_RANDOM_ENCODING)}${TEMP_SUFFIX}`,
  );
  let renamed = false;
  try {
    const fd = openSync(tempPath, EXCLUSIVE_CREATE_FLAG, mode);
    try {
      // WHY: one writeSync may write only part of the text; this loops until done.
      writeFileSync(fd, text);
      // WHY: the create mode is reduced by the umask; set it explicitly.
      fchmodSync(fd, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tempPath, targetPath);
    renamed = true;
    // WHY: the rename is durable only once the directory entry is flushed.
    // Best-effort: the approval is already saved, and some filesystems
    // (Windows, FUSE, network mounts) cannot open or fsync a directory, so a
    // failure here must not report the approval as lost.
    try {
      const dirFd = openSync(directory, DIRECTORY_OPEN_FLAG);
      try {
        fsyncSync(dirFd);
      } finally {
        closeSync(dirFd);
      }
    } catch {
      // WHY: durability of the directory entry is a bonus, not a requirement.
    }
  } finally {
    if (!renamed) rmSync(tempPath, { force: true });
  }
}

/**
 * One line per binding with the command's owning extension. WHY: users judge
 * what a key will do, not raw JSON; showing the resolved owner reveals keys
 * that point at an unexpected extension.
 */
export function formatProjectBindings(bindings: ReadonlyMap<string, unknown>, lookup?: CommandLookup): string[] {
  const lines: string[] = [];
  for (const [key, target] of bindings) {
    if (target === null || typeof target !== "object" || !("command" in target)) continue;
    const command = String((target as { command: string }).command);
    // WHY: without a lookup (startup notice) only key and command are shown.
    const info = lookup?.(commandName(command));
    const parts = [info?.path, info?.description].filter((part): part is string => part !== undefined && part !== "");
    const detail =
      lookup === undefined ? "" : info === undefined ? UNREGISTERED_COMMAND_NOTE : parts.map(visibleText).join(" - ");
    lines.push(`${visibleText(key)} -> ${visibleText(command)}${detail.length > 0 ? `  (${detail})` : ""}`);
  }
  return lines;
}

/** Resolve the file a write must replace. WHY: follow symlinks when writing. */
function resolveGlobalTarget(globalPath: string): string {
  try {
    return realpathSync(globalPath);
  } catch {
    // WHY: a missing file is the first approval; write at the given path.
    return globalPath;
  }
}

/** Read the global config text; a missing file reads as empty. */
function readGlobalText(path: string): { text?: string; error?: string } {
  try {
    return { text: readFileSync(path, TEXT_ENCODING) };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { text: undefined }
      : { error: (error as Error).message };
  }
}

/**
 * Parse the global config for an approval write, or explain why not.
 * WHY: rewriting a file whose shape we do not understand could drop the
 * user's settings or approvals, so only the expected shape is updated.
 */
function approvableGlobalConfig(text: string | undefined): Record<string, unknown> | string {
  if (text === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return (error as Error).message;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return "configuration must be a JSON object";
  }
  const record = parsed as Record<string, unknown>;
  const overlays = record.projectOverlays;
  if (overlays !== undefined) {
    if (typeof overlays !== "object" || overlays === null || Array.isArray(overlays)) {
      return "projectOverlays must be an object";
    }
    const allow = (overlays as Record<string, unknown>).allow;
    if (allow !== undefined && !Array.isArray(allow)) return "projectOverlays.allow must be an array";
  }
  return record;
}

function prepareApprovalCandidate(
  ctx: ExtensionContext,
  globalPath: string,
  projectPath: string,
): ApprovalCandidate | undefined {
  if (!ctx.hasUI || ctx.mode !== INTERACTIVE_MODE) {
    ctx.ui.notify("pi-prefix: project overlays can only be approved in the interactive terminal UI", "error");
    return undefined;
  }
  if (!ctx.isProjectTrusted()) {
    ctx.ui.notify("pi-prefix: trust this project in Pi before approving its overlay", "error");
    return undefined;
  }
  const read = readOverlayFile(projectPath);
  if (read.kind !== "bytes") {
    ctx.ui.notify(
      read.kind === "absent"
        ? `pi-prefix: no project overlay at ${projectPath}`
        : `pi-prefix: project overlay not approvable: ${read.reason}`,
      "error",
    );
    return undefined;
  }
  // WHY realpath: a dotfiles-managed config is often a symlink; writing to
  // its target keeps the link instead of replacing it with a plain file.
  const targetPath = resolveGlobalTarget(globalPath);
  const before = readGlobalText(targetPath);
  if (before.error !== undefined) {
    ctx.ui.notify(`pi-prefix: cannot update ${globalPath}: ${before.error}`, "error");
    return undefined;
  }
  const globalConfig = approvableGlobalConfig(before.text);
  if (typeof globalConfig === "string") {
    ctx.ui.notify(`pi-prefix: cannot update ${globalPath}: ${globalConfig}`, "error");
    return undefined;
  }
  // WHY: the loader checks overlays against the user's raw global bindings,
  // including keys removed with null; approval must use the same set.
  const user = readUserBindings(dirname(globalPath));
  if (user.errors.length > 0) {
    ctx.ui.notify(`pi-prefix: fix ${globalPath} before approving: ${user.errors.join("; ")}`, "error");
    return undefined;
  }
  const parsed = parseProjectOverlay(read.bytes.toString(TEXT_ENCODING), projectPath, user.bindings);
  if (parsed.layer === undefined) {
    ctx.ui.notify(`pi-prefix: overlay not approvable: ${parsed.problems.join("; ")}`, "error");
    return undefined;
  }
  return {
    targetPath,
    beforeText: before.text,
    globalConfig,
    bindings: parsed.layer.bindings ?? new Map(),
    approval: { path: canonicalProjectPath(ctx.cwd), sha256: hashOverlay(read.bytes) },
  };
}

/**
 * Record approval of the current project's overlay in the global config.
 * WHY: consent must be a deliberate user step that pins the exact bytes the
 * user reviewed; the overlay is re-read once so what is shown is what is pinned.
 */
export async function allowProject(
  ctx: ExtensionContext,
  globalPath: string,
  projectPath: string,
  lookup: CommandLookup,
): Promise<void> {
  const candidate = prepareApprovalCandidate(ctx, globalPath, projectPath);
  if (candidate === undefined) return;
  const choice = await ctx.ui.select(
    [
      "Approve pi-prefix project overlay?",
      `project: ${visibleText(candidate.approval.path)}`,
      `sha256: ${candidate.approval.sha256}`,
      "",
      ...formatProjectBindings(candidate.bindings, lookup),
    ].join("\n"),
    [APPROVE_DECLINE_OPTION, APPROVE_ACCEPT_OPTION],
  );
  if (choice !== APPROVE_ACCEPT_OPTION) {
    ctx.ui.notify("pi-prefix: project overlay not approved", "info");
    return;
  }
  // WHY: the dialog can stay open indefinitely; if either file changed in
  // the meantime, what the user saw is no longer what would be written.
  const overlayNow = readOverlayFile(projectPath);
  if (overlayNow.kind !== "bytes" || hashOverlay(overlayNow.bytes) !== candidate.approval.sha256) {
    ctx.ui.notify("pi-prefix: project overlay changed during review; run /pi-prefix allow-project again", "error");
    return;
  }
  if (readGlobalText(candidate.targetPath).text !== candidate.beforeText) {
    ctx.ui.notify(`pi-prefix: ${globalPath} changed during review; run /pi-prefix allow-project again`, "error");
    return;
  }
  const overlays = (candidate.globalConfig.projectOverlays as { allow?: ProjectOverlayApproval[] } | undefined) ?? {};
  const allow = (overlays.allow ?? []).filter((entry) => entry.path !== candidate.approval.path);
  candidate.globalConfig.projectOverlays = { ...overlays, allow: [...allow, candidate.approval] };
  try {
    writeGlobalConfig(candidate.targetPath, `${JSON.stringify(candidate.globalConfig, null, JSON_INDENT)}\n`);
  } catch (error) {
    ctx.ui.notify(`pi-prefix: cannot update ${globalPath}: ${(error as Error).message}`, "error");
    return;
  }
  ctx.ui.notify(`pi-prefix: project overlay approved for ${candidate.approval.path}; run /reload to apply`, "info");
}
