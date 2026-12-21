import type { ExtensionAPI, ExtensionContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { CustomEditor, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { EditorComponent, EditorTheme, KeyId, TUI } from "@earendil-works/pi-tui";
import { loadConfig } from "./src/config.ts";
import type { EffectivePrefixConfig, LoadConfigResult } from "./src/config-schema.ts";
import type { PrefixConflict } from "./src/conflicts.ts";
import { findPrefixConflicts } from "./src/conflicts.ts";
import { commandName, visibleText } from "./src/overlay-policy.ts";
import { PROJECT_STATUS_MARKER, PrefixEditor } from "./src/prefix-editor.ts";
import { allowProject, formatProjectBindings } from "./src/project-approval.ts";

const STATUS_KEY = "pi-prefix";
const STATUS_COMMAND = "pi-prefix";
const SHORTCUT_DESCRIPTION = "Activate the pi-prefix prefix key";
// WHY: third-party shortcut collisions cannot be inventoried publicly; Pi
// resolves them by load order and reports them under Extension issues.
const THIRD_PARTY_LIMIT_NOTE =
  "Third-party extension shortcut collisions are reported by Pi under [Extension issues] and resolved by load order.";
// WHY: only extension-owned commands can execute through sendUserMessage;
// built-in interactive commands and templates need the editor-submit path.
const EXTENSION_COMMAND_SOURCE = "extension";
const DELIVER_WHILE_BUSY = "steer";
// WHY: the only way to approve a project overlay; an explicit, reviewed user
// action replaces the old implicit trust of any project file.
const ALLOW_PROJECT_SUBCOMMAND = "allow-project";
const OVERLAY_NOTICE_LEVEL = "warning";
const PROJECT_IDLE_STATUS = `prefix ${PROJECT_STATUS_MARKER}`;

type SessionState = {
  result: LoadConfigResult;
  projectTrusted: boolean;
  wrapper: PrefixEditor | undefined;
  conflicts: PrefixConflict[];
  shortcutRegistered: boolean;
};

function formatDiagnostics(result: LoadConfigResult, level: "error" | "warning"): string[] {
  return result.diagnostics
    .filter((diagnostic) => diagnostic.level === level)
    .map((diagnostic) => `${diagnostic.path}: ${diagnostic.message}`);
}

function bindingSummary(state: SessionState): string {
  const bindings = state.result.config?.bindings;
  if (bindings === undefined) return "none";
  return [...bindings.entries()]
    .map(([key, target]) => {
      const description =
        "action" in target
          ? `action ${target.action}`
          : "command" in target
            ? `command ${target.command}${target.submit ? " (submit)" : ""}`
            : `event ${target.event}`;
      const origin = state.result.config?.projectKeys.has(key) ? ` ${PROJECT_STATUS_MARKER}` : "";
      return `${key} -> ${description}${origin}`;
    })
    .join(", ");
}

function statusMessage(
  state: SessionState | undefined,
  agentDir: string,
  inactiveResult: LoadConfigResult | undefined,
): string {
  if (state === undefined || state.result.config === undefined) {
    const lines = [
      "pi-prefix: inactive",
      `global config: ${agentDir}/pi-prefix.json`,
      "No effective prefix and bindings. See the package README for configuration.",
    ];
    // WHY: startup notices scroll away; the status command is where users
    // look later to learn why the extension is off.
    if (inactiveResult !== undefined) {
      for (const error of formatDiagnostics(inactiveResult, "error")) {
        lines.push(`error: ${error}`);
      }
      for (const warning of formatDiagnostics(inactiveResult, "warning")) {
        lines.push(`warning: ${warning}`);
      }
    }
    return lines.join(" | ");
  }
  const { config } = state.result;
  const lines = [
    state.conflicts.length > 0 ? "pi-prefix: disabled (conflicts)" : "pi-prefix: active",
    `prefix: ${config.prefix}`,
    `timeout: ${config.timeoutMs}ms`,
    `bindings: ${bindingSummary(state)}`,
    `project trusted: ${state.projectTrusted ? "yes" : "no"}`,
    `global: ${state.result.globalPath}`,
    `project: ${state.result.projectPath} (${state.result.projectState})`,
  ];
  for (const error of formatDiagnostics(state.result, "error")) {
    lines.push(`error: ${error}`);
  }
  for (const warning of formatDiagnostics(state.result, "warning")) {
    lines.push(`warning: ${warning}`);
  }
  for (const conflict of state.conflicts) {
    lines.push(`conflict: ${conflict.key} is bound to ${conflict.keybinding}`);
  }
  lines.push(THIRD_PARTY_LIMIT_NOTE);
  return lines.join(" | ");
}

function findExtensionCommand(pi: ExtensionAPI, name: string) {
  return pi.getCommands().find((available) => available.name === name && available.source === EXTENSION_COMMAND_SOURCE);
}

function notifyLoadDiagnostics(ctx: ExtensionContext, result: LoadConfigResult): void {
  for (const error of formatDiagnostics(result, "error")) {
    ctx.ui.notify(`pi-prefix: ${error}`, "error");
  }
  for (const warning of formatDiagnostics(result, "warning")) {
    ctx.ui.notify(`pi-prefix: ${warning}`, "warning");
  }
}

function buildOverlayNotice(result: LoadConfigResult, config: EffectivePrefixConfig): string | undefined {
  if (config.projectKeys.size === 0) return undefined;
  // WHY: repository-defined keys must be visible when they go live, with
  // what each one runs, not just which keys exist.
  const projectBindings = formatProjectBindings(
    new Map([...config.projectKeys].map((key) => [key, config.bindings.get(key)])),
  );
  return `pi-prefix: project overlay active (${visibleText(result.projectPath)}): ${projectBindings.join(", ")}`;
}

function registerPrefixShortcut(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  sessionState: SessionState,
  config: EffectivePrefixConfig,
  wrapper: PrefixEditor,
  keybindings: KeybindingsManager,
  overlayNotice: string | undefined,
): void {
  // WHY: the editor factory is the only place Pi hands extensions the
  // authoritative keybinding manager, so conflict scanning and native
  // registration both happen here, once per session.
  const conflicts = findPrefixConflicts(config.prefix, keybindings);
  if (conflicts.length > 0) {
    sessionState.conflicts = conflicts;
    const ids = conflicts.map((conflict) => conflict.keybinding).join(", ");
    ctx.ui.notify(`pi-prefix disabled: prefix ${config.prefix} conflicts with ${ids}`, "error");
    wrapper.dispose();
    return;
  }
  pi.registerShortcut(config.prefix as KeyId, {
    description: SHORTCUT_DESCRIPTION,
    handler: () => {
      sessionState.wrapper?.activate();
    },
  });
  sessionState.shortcutRegistered = true;
  if (overlayNotice !== undefined) {
    // WHY warning: Pi shows info notices in one status line that the
    // next status (such as /reload's "Reloaded ...") overwrites in
    // place, which hid this notice after a reload.
    ctx.ui.notify(overlayNotice, OVERLAY_NOTICE_LEVEL);
    ctx.ui.setStatus(STATUS_KEY, PROJECT_IDLE_STATUS);
  }
}

function mountSessionEditor(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  sessionState: SessionState,
  overlayNotice: string | undefined,
): void {
  const isExtensionCommand = (command: string): boolean => findExtensionCommand(pi, commandName(command)) !== undefined;
  const previousFactory = ctx.ui.getEditorComponent();
  ctx.ui.setEditorComponent((tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => {
    const inner: EditorComponent = previousFactory
      ? previousFactory(tui, theme, keybindings)
      : new CustomEditor(tui, theme, keybindings);
    const config = sessionState.result.config;
    if (config === undefined) {
      return inner;
    }
    const wrapper = new PrefixEditor(tui, theme, keybindings, inner, {
      config,
      emitEvent: (event, payload) => pi.events.emit(event, payload),
      setStatus: (text) => ctx.ui.setStatus(STATUS_KEY, text),
      notify: (message, type) => ctx.ui.notify(message, type),
      isExtensionCommand,
      idleStatus: overlayNotice !== undefined ? PROJECT_IDLE_STATUS : undefined,
      dispatchExtensionCommand: (command) => {
        if (!isExtensionCommand(command)) return false;
        // WHY: newer Pi hosts treat a starting run as busy and reject
        // sendUserMessage without deliverAs; steer matches what Enter does
        // for typed input while the agent is working.
        pi.sendUserMessage(command, { expandPromptTemplates: true, deliverAs: DELIVER_WHILE_BUSY });
        return true;
      },
    });
    if (!sessionState.shortcutRegistered) {
      registerPrefixShortcut(pi, ctx, sessionState, config, wrapper, keybindings, overlayNotice);
    }
    sessionState.wrapper = wrapper;
    return wrapper;
  });
}

/** Register the `/pi-prefix` command and session editor hooks. */
export function setupPiPrefix(pi: ExtensionAPI, options: { agentDir: string }): void {
  let state: SessionState | undefined;
  // WHY: an inactive session has no SessionState, but its load diagnostics
  // must stay reachable from the status command.
  let inactiveResult: LoadConfigResult | undefined;

  pi.registerCommand(STATUS_COMMAND, {
    description: `Show pi-prefix status; "${ALLOW_PROJECT_SUBCOMMAND}" approves this project's overlay`,
    handler: async (args: string, ctx: ExtensionContext) => {
      if (args.trim() === ALLOW_PROJECT_SUBCOMMAND) {
        const paths = loadConfig({ agentDir: options.agentDir, cwd: ctx.cwd, projectTrusted: false });
        await allowProject(ctx, paths.globalPath, paths.projectPath, (name) => {
          const command = findExtensionCommand(pi, name);
          return command === undefined
            ? undefined
            : { description: command.description, path: command.sourceInfo?.path };
        });
        return;
      }
      ctx.ui.notify(statusMessage(state, options.agentDir, inactiveResult), "info");
    },
  });

  pi.on("session_start", (_event, ctx) => {
    if (!ctx.hasUI) return;
    const result = loadConfig({
      agentDir: options.agentDir,
      cwd: ctx.cwd,
      projectTrusted: ctx.isProjectTrusted(),
    });
    notifyLoadDiagnostics(ctx, result);
    if (result.config === undefined) {
      // WHY: absence of a full map is ordinary; the extension stays inert
      // without touching the editor chain.
      inactiveResult = result;
      return;
    }
    inactiveResult = undefined;
    const overlayNotice = buildOverlayNotice(result, result.config);
    state = {
      result,
      projectTrusted: ctx.isProjectTrusted(),
      wrapper: undefined,
      conflicts: [],
      shortcutRegistered: false,
    };
    mountSessionEditor(pi, ctx, state, overlayNotice);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    state?.wrapper?.dispose();
    state = undefined;
    inactiveResult = undefined;
    ctx.ui.setStatus(STATUS_KEY, undefined);
  });
}

export default function (pi: ExtensionAPI): void {
  setupPiPrefix(pi, { agentDir: getAgentDir() });
}
