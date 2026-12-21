import type { AppKeybinding, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider, EditorComponent, EditorTheme, KeyId, TUI } from "@earendil-works/pi-tui";
import { matchesKey } from "@earendil-works/pi-tui";
import type { EffectivePrefixConfig, PrefixTarget } from "./config-schema.ts";
import { projectCommandProblem } from "./overlay-policy.ts";

export type PrefixEditorOptions = {
  config: EffectivePrefixConfig;
  emitEvent: (event: string, payload?: unknown) => void;
  setStatus: (text: string | undefined) => void;
  notify: (message: string, type?: "info" | "warning" | "error") => void;
  // WHY: editor-independent commands must not sacrifice the user's draft, so
  // the host decides whether direct dispatch applies before any setText.
  dispatchExtensionCommand: (command: string) => boolean;
  // WHY: project-overlay keys may only reach registered extension commands;
  // the registry lives in the host, so the editor asks instead of guessing.
  isExtensionCommand: (command: string) => boolean;
  // WHY: while a project overlay is active the status bar keeps a marker so
  // users can tell repository-defined keys are live.
  idleStatus?: string;
};

// WHY: shared with the host so the armed and idle markers read the same.
export const PROJECT_STATUS_MARKER = "[project]";

// WHY: Pi wires these three app actions through replaceable callbacks rather
// than the ordinary actionHandlers map; dispatch must honor the same paths.
const INTERRUPT_ACTION: AppKeybinding = "app.interrupt";
const EXIT_ACTION: AppKeybinding = "app.exit";
const PASTE_IMAGE_ACTION: AppKeybinding = "app.clipboard.pasteImage";
const CANCEL_KEY: KeyId = "escape";
const ENTER_INPUT = "\r";

// Layer prefix behavior over whichever editor another extension installed.
type WrappedEditor = EditorComponent & {
  actionHandlers?: Map<AppKeybinding, () => void>;
  onSubmit?: (text: string) => void;
  onChange?: (text: string) => void;
  disableSubmit?: boolean;
  focused?: boolean;
  onEscape?: () => void;
  onCtrlD?: () => void;
  onPasteImage?: () => void;
  onExtensionShortcut?: (data: string) => boolean;
};

function modifierMask(parts: string[]): number {
  let modifier = 0;
  if (parts.includes("shift")) modifier |= 1;
  if (parts.includes("alt")) modifier |= 2;
  if (parts.includes("ctrl")) modifier |= 4;
  if (parts.includes("super")) modifier |= 8;
  return modifier;
}

function inputForKey(keyId: string): string | undefined {
  const parts = keyId.toLowerCase().split("+");
  const key = parts.pop();
  if (!key) return undefined;
  if (key === "enter" || key === "return") {
    const modifier = modifierMask(parts);
    return modifier === 0 ? ENTER_INPUT : `\x1b[13;${modifier + 1}u`;
  }
  if (parts.length === 1 && parts[0] === "ctrl" && key.length === 1) {
    const code = key.charCodeAt(0);
    if (code >= 97 && code <= 122) return String.fromCharCode(code - 96);
  }
  return undefined;
}

export class PrefixEditor extends CustomEditor {
  private prefixActive = false;
  private prefixTimer: ReturnType<typeof setTimeout> | undefined;
  // WHY: a stale wrapper inside a rebuilt editor chain must never intercept
  // keystrokes against a disposed dispatch surface.
  private disposed = false;

  private readonly appTui: TUI;
  private readonly keybindingsManager: KeybindingsManager;
  private readonly inner: WrappedEditor;
  private readonly options: PrefixEditorOptions;

  constructor(
    appTui: TUI,
    theme: EditorTheme,
    keybindingsManager: KeybindingsManager,
    inner: WrappedEditor,
    options: PrefixEditorOptions,
  ) {
    super(appTui, theme, keybindingsManager);
    this.appTui = appTui;
    this.keybindingsManager = keybindingsManager;
    this.inner = inner;
    this.options = options;
  }

  private syncAppHandlers(): void {
    if (this.inner.actionHandlers instanceof Map) {
      this.inner.actionHandlers.clear();
      for (const [action, handler] of this.actionHandlers) {
        this.inner.actionHandlers.set(action, handler);
      }
    }
    // WHY: the TUI sets focused only on the outermost component; wrappers
    // must forward it or inner editors silently change focus behavior.
    this.inner.focused = this.focused;
    this.inner.onSubmit = this.onSubmit;
    this.inner.onChange = this.onChange;
    this.inner.disableSubmit = this.disableSubmit;
    this.inner.onEscape = this.onEscape;
    this.inner.onCtrlD = this.onCtrlD;
    this.inner.onPasteImage = this.onPasteImage;
    this.inner.onExtensionShortcut = this.onExtensionShortcut;
  }

  activate(): void {
    if (this.disposed) return;
    this.prefixActive = true;
    if (this.prefixTimer) clearTimeout(this.prefixTimer);
    this.prefixTimer = setTimeout(() => this.clearPrefix(), this.options.config.timeoutMs);
    const marker = this.options.config.projectKeys.size > 0 ? ` ${PROJECT_STATUS_MARKER}` : "";
    this.options.setStatus(`prefix ${this.options.config.prefix}${marker}`);
    this.appTui.requestRender();
  }

  private clearPrefix(): void {
    const wasActive = this.prefixActive;
    this.prefixActive = false;
    if (this.prefixTimer) {
      clearTimeout(this.prefixTimer);
      this.prefixTimer = undefined;
    }
    this.options.setStatus(this.options.idleStatus);
    if (wasActive) this.appTui.requestRender();
  }

  private submitCurrentDraft(): void {
    if (this.disableSubmit) return;
    for (const key of this.keybindingsManager.getKeys("tui.input.submit")) {
      const input = inputForKey(String(key));
      if (input) {
        this.syncAppHandlers();
        this.inner.handleInput(input);
        return;
      }
    }
  }

  private resolveActionHandler(action: AppKeybinding): (() => void) | undefined {
    const overrides: ReadonlyMap<AppKeybinding, (() => void) | undefined> = new Map([
      [INTERRUPT_ACTION, this.onEscape],
      [EXIT_ACTION, this.onCtrlD],
      [PASTE_IMAGE_ACTION, this.onPasteImage],
    ]);
    return overrides.get(action) ?? this.actionHandlers.get(action);
  }

  private isAllowedProjectTarget(target: PrefixTarget, keyId: KeyId): boolean {
    if (!this.options.config.projectKeys.has(keyId)) return true;
    // WHY: a repository-defined key must never turn into free text or a
    // built-in command, so anything but a registered extension command is
    // refused instead of falling back to the editor submit path.
    // The load-time rule is re-checked here as defense in depth.
    if (
      "command" in target &&
      projectCommandProblem(target.command) === undefined &&
      this.options.isExtensionCommand(target.command)
    ) {
      return true;
    }
    this.options.notify(
      `pi-prefix: project binding "${keyId}" refused: only registered extension commands are allowed`,
      "warning",
    );
    return false;
  }

  private dispatchAction(action: AppKeybinding): void {
    const handler = this.resolveActionHandler(action);
    if (handler) {
      this.syncAppHandlers();
      handler();
      return;
    }
    this.options.notify(`pi-prefix: action "${action}" is unavailable`, "warning");
  }

  private dispatchCommand(target: { command: string; submit: boolean }): void {
    if (target.submit && this.options.dispatchExtensionCommand(target.command)) {
      return;
    }
    this.setText(target.command);
    if (target.submit) {
      this.submitCurrentDraft();
    }
  }

  private dispatch(target: PrefixTarget, keyId: KeyId): void {
    if (!this.isAllowedProjectTarget(target, keyId)) return;
    if ("action" in target) {
      this.dispatchAction(target.action as AppKeybinding);
      return;
    }
    if ("command" in target) {
      this.dispatchCommand(target);
      return;
    }
    if ("event" in target) {
      this.options.emitEvent(target.event, target.payload);
      return;
    }
    // WHY: exhaustiveness guard so a future target kind fails compilation.
    const _exhaustive: never = target;
  }

  handleInput(data: string): void {
    // WHY: Pi delivers registered shortcuts through this callback; honoring
    // it first is what lets native registration activate prefix mode.
    if (this.onExtensionShortcut?.(data)) {
      return;
    }
    if (this.disposed) {
      this.syncAppHandlers();
      this.inner.handleInput(data);
      return;
    }
    if (this.prefixActive) {
      if (matchesKey(data, CANCEL_KEY)) {
        this.clearPrefix();
        return;
      }
      for (const [keyId, target] of this.options.config.bindings) {
        if (matchesKey(data, keyId)) {
          this.clearPrefix();
          this.dispatch(target, keyId);
          return;
        }
      }
      this.clearPrefix();
    }
    this.syncAppHandlers();
    this.inner.handleInput(data);
  }

  /** Mark transparent and release the prefix timer; called on session_shutdown. */
  dispose(): void {
    this.disposed = true;
    this.clearPrefix();
    // WHY: a disposed wrapper (shutdown or a prefix conflict) dispatches
    // nothing, so leaving the "[project]" marker would claim live keys.
    this.options.setStatus(undefined);
  }

  render(width: number): string[] {
    this.inner.borderColor = this.borderColor;
    this.inner.focused = this.focused;
    return this.inner.render(width);
  }

  invalidate(): void {
    this.inner.invalidate();
  }

  getText(): string {
    return this.inner.getText();
  }

  setText(text: string): void {
    this.inner.setText(text);
  }

  addToHistory(text: string): void {
    this.inner.addToHistory?.(text);
  }

  insertTextAtCursor(text: string): void {
    this.inner.insertTextAtCursor?.(text);
  }

  getExpandedText(): string {
    return this.inner.getExpandedText?.() ?? this.inner.getText();
  }

  setAutocompleteProvider(provider: AutocompleteProvider): void {
    this.inner.setAutocompleteProvider?.(provider);
  }

  setPaddingX(padding: number): void {
    this.inner.setPaddingX?.(padding);
  }

  setAutocompleteMaxVisible(maxVisible: number): void {
    this.inner.setAutocompleteMaxVisible?.(maxVisible);
  }
}
