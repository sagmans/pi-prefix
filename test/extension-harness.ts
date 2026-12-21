import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EditorComponent } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "@earendil-works/pi-tui";
import { setupPiPrefix } from "../index.ts";
import { hashOverlay } from "../src/overlay-policy.ts";

export type SavedShortcut = { shortcut: string; handler: () => void };

export type UserMessage = { content: string; options?: Record<string, unknown> };

export type Harness = {
  pi: Record<string, unknown>;
  priorFactory: ((tui: unknown, theme: unknown, keybindings: unknown) => EditorComponent) | undefined;
  commands: Map<string, (args: string, ctx: unknown) => Promise<void>>;
  shortcuts: SavedShortcut[];
  userMessages: UserMessage[];
  availableCommands: Array<{ name: string; source: string }>;
  events: Array<{ event: string; payload?: unknown }>;
  notifications: Array<{ message: string; type?: string }>;
  statuses: Array<[string, string | undefined]>;
  editorFactory: ((tui: unknown, theme: unknown, keybindings: unknown) => EditorComponent) | undefined;
  handlers: Map<string, (event: unknown, ctx: unknown) => void>;
  startSession: (options: { cwd: string; trusted: boolean }) => void;
  notifyCount: (level: string) => number;
};

/** Create a lightweight in-memory Pi host harness for extension integration tests. */
export function makeHarness(agentDir: string): Harness {
  const commands = new Map();
  const shortcuts: SavedShortcut[] = [];
  const userMessages: UserMessage[] = [];
  const availableCommands: Array<{ name: string; source: string }> = [{ name: "plan", source: "extension" }];
  const events: Array<{ event: string; payload?: unknown }> = [];
  const notifications: Array<{ message: string; type?: string }> = [];
  const statuses: Array<[string, string | undefined]> = [];
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
  let editorFactory: Harness["editorFactory"];
  let priorFactory: Harness["editorFactory"];
  const pi = {
    registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
      commands.set(name, options.handler);
    },
    registerShortcut: (shortcut: string, options: { handler: () => void }) => {
      shortcuts.push({ shortcut, handler: options.handler });
    },
    getCommands: () => availableCommands.map((command) => ({ ...command })),
    sendUserMessage: (content: string, options?: Record<string, unknown>) => {
      userMessages.push({ content, options });
    },
    events: {
      emit: (event: string, payload?: unknown) => events.push({ event, payload }),
    },
    on: (event: string, handler: (event: unknown, ctx: unknown) => void) => {
      handlers.set(event, handler);
    },
  };
  const harness: Harness = {
    pi,
    priorFactory,
    commands,
    shortcuts,
    userMessages,
    availableCommands,
    events,
    notifications,
    statuses,
    editorFactory,
    handlers,
    startSession: () => {},
    notifyCount: () => 0,
  };
  harness.startSession = ({ cwd, trusted }) => {
    const ctx = {
      cwd,
      hasUI: true,
      isProjectTrusted: () => trusted,
      ui: {
        getEditorComponent: () => harness.priorFactory ?? editorFactory,
        setEditorComponent: (factory: Harness["editorFactory"]) => {
          editorFactory = factory;
          harness.editorFactory = factory;
        },
        notify: (message: string, type?: string) => notifications.push({ message, type }),
        setStatus: (key: string, text: string | undefined) => statuses.push([key, text]),
      },
    };
    handlers.get("session_start")?.({}, ctx);
  };
  harness.notifyCount = (level) => notifications.filter((n) => n.type === level).length;
  setupPiPrefix(pi as never, { agentDir });
  return harness;
}

export function writeAgentConfig(agentDir: string, value: unknown): void {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "pi-prefix.json"), JSON.stringify(value));
}

export function makeKeybindings(defaults: Record<string, unknown> = {}): KeybindingsManager {
  const definitions: Record<string, { defaultKeys: unknown }> = {
    "tui.input.submit": { defaultKeys: "enter" },
    ...Object.fromEntries(Object.entries(defaults).map(([id, keys]) => [id, { defaultKeys: keys }])),
  };
  return new KeybindingsManager(definitions as never);
}

const TUI = { requestRender() {} };
const THEME = { borderColor: (str: string) => str };

export function mount(harness: Harness, keybindings: KeybindingsManager): EditorComponent & { activate?: () => void } {
  assert.ok(harness.editorFactory, "editor factory not installed");
  return harness.editorFactory(TUI, THEME, keybindings) as never;
}

export type ApproveContext = {
  ctx: Record<string, unknown>;
  dialogs: Array<{ title: string; options: string[] }>;
  notifications: Array<{ message: string; type?: string }>;
};

export function makeApproveContext(
  cwd: string,
  answer: string | undefined,
  overrides: Record<string, unknown> = {},
): ApproveContext {
  const dialogs: ApproveContext["dialogs"] = [];
  const notifications: ApproveContext["notifications"] = [];
  const ctx = {
    cwd,
    hasUI: true,
    mode: "tui",
    isProjectTrusted: () => true,
    ui: {
      notify: (message: string, type?: string) => notifications.push({ message, type }),
      select: async (title: string, options: string[]) => {
        dialogs.push({ title, options });
        return answer;
      },
    },
    ...overrides,
  };
  return { ctx, dialogs, notifications };
}

export function makeApproveEnv(overlay: unknown = { bindings: { w: { command: "/plan", submit: true } } }) {
  const root = mkdtempSync(join(tmpdir(), "pi-prefix-approve-"));
  const agentDir = join(root, "agent");
  const projectDir = join(root, "project");
  mkdirSync(join(projectDir, ".pi"), { recursive: true });
  writeAgentConfig(agentDir, { prefix: "ctrl+x", bindings: { h: { command: "/hotkeys", submit: true } } });
  writeFileSync(
    join(projectDir, ".pi", "pi-prefix.json"),
    typeof overlay === "string" ? overlay : JSON.stringify(overlay),
  );
  const harness = makeHarness(agentDir);
  const handler = harness.commands.get("pi-prefix");
  assert.ok(handler);
  const globalPath = join(agentDir, "pi-prefix.json");
  return { agentDir, projectDir, handler, globalPath, before: readFileSync(globalPath, "utf8") };
}

/** Write an approved overlay matching the fixture file and mount its session editor. */
export function startApprovedOverlaySession(keybindings: Record<string, unknown> = {}): Harness {
  const env = makeApproveEnv();
  const raw = readFileSync(join(env.projectDir, ".pi", "pi-prefix.json"));
  writeAgentConfig(env.agentDir, {
    prefix: "ctrl+x",
    bindings: { h: { command: "/hotkeys", submit: true } },
    projectOverlays: { allow: [{ path: realpathSync.native(env.projectDir), sha256: hashOverlay(raw) }] },
  });
  const harness = makeHarness(env.agentDir);
  harness.startSession({ cwd: env.projectDir, trusted: true });
  // WHY: the notice waits until the editor proves the prefix has no conflict.
  mount(harness, makeKeybindings(keybindings));
  return harness;
}
