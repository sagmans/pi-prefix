import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
// WHY: rebranded Pi distributions may rename the project config directory;
// the exported constant is the only rebrand-safe source.
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import {
  type ConfigDiagnostic,
  type LoadConfigOptions,
  type LoadConfigResult,
  type ParsedLayer,
  type PrefixTarget,
  type ProjectOverlayState,
  parseLayer,
} from "./config-schema.ts";
import { evaluateApprovedOverlay, overlayExists, readOverlayFile } from "./overlay-policy.ts";

const DEFAULT_TIMEOUT_MS = 2000;
const CONFIG_FILE_NAME = "pi-prefix.json";
const TEXT_ENCODING = "utf8";
const DEFAULTS_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "defaults.json");

function readRaw(path: string): string | undefined {
  try {
    return readFileSync(path, TEXT_ENCODING);
  } catch {
    // WHY: absence is ordinary; only malformed content is a diagnostic.
    return undefined;
  }
}

function readLayer(path: string, isDefaults: boolean, diagnostics: ConfigDiagnostic[]): ParsedLayer | undefined {
  const raw = readRaw(path);
  return raw === undefined ? undefined : parseLayer(raw, path, isDefaults, diagnostics);
}

/**
 * The user's own binding keys, including keys they removed with null. WHY:
 * approval and loading must agree on which keys an overlay may not touch;
 * the effective map drops nulls and is empty when the extension is inactive.
 */
export function readUserBindings(agentDir: string): {
  bindings?: ReadonlyMap<KeyId, PrefixTarget | null>;
  errors: string[];
} {
  const diagnostics: ConfigDiagnostic[] = [];
  const layer = readLayer(join(agentDir, CONFIG_FILE_NAME), false, diagnostics);
  return {
    bindings: layer?.bindings,
    errors: diagnostics.filter((d) => d.level === "error").map((d) => d.message),
  };
}

function resolveProjectLayer(
  options: LoadConfigOptions,
  projectPath: string,
  globalLayer: ParsedLayer | undefined,
  diagnostics: ConfigDiagnostic[],
): { state: ProjectOverlayState; layer?: ParsedLayer } {
  // WHY trust first: an untrusted project's overlay is never opened, so its
  // content or file type cannot affect the session at all.
  if (!options.projectTrusted) {
    return { state: overlayExists(projectPath) ? "untrusted" : "absent" };
  }
  const read = readOverlayFile(projectPath);
  if (read.kind === "absent") {
    return { state: "absent" };
  }
  if (read.kind === "refused") {
    diagnostics.push({ level: "warning", path: projectPath, message: `project overlay ignored: ${read.reason}` });
    return { state: "rejected" };
  }
  const evaluated = evaluateApprovedOverlay(read.bytes, projectPath, options.cwd, globalLayer);
  diagnostics.push(...evaluated.diagnostics);
  return evaluated.layer !== undefined
    ? { state: evaluated.state, layer: evaluated.layer }
    : { state: evaluated.state };
}

function mergeBindings(
  globalLayer: ParsedLayer | undefined,
  projectLayer: ParsedLayer | undefined,
): { bindings: Map<KeyId, PrefixTarget>; projectKeys: Set<KeyId> } {
  const bindings = new Map<KeyId, PrefixTarget>();
  for (const [key, target] of globalLayer?.bindings ?? []) {
    if (target !== null) bindings.set(key, target);
  }
  const projectKeys = new Set<KeyId>();
  for (const [key, target] of projectLayer?.bindings ?? []) {
    if (target === null) continue;
    bindings.set(key, target);
    projectKeys.add(key);
  }
  return { bindings, projectKeys };
}

/** Load and validate defaults, global config, and any approved project overlay. */
export function loadConfig(options: LoadConfigOptions): LoadConfigResult {
  const diagnostics: ConfigDiagnostic[] = [];
  const globalPath = join(options.agentDir, CONFIG_FILE_NAME);
  const projectPath = join(options.cwd, CONFIG_DIR_NAME, CONFIG_FILE_NAME);

  const defaultsLayer = readLayer(DEFAULTS_PATH, true, diagnostics);
  const globalLayer = readLayer(globalPath, false, diagnostics);
  const projectResolution = resolveProjectLayer(options, projectPath, globalLayer, diagnostics);

  const result: LoadConfigResult = {
    diagnostics,
    globalPath,
    projectPath,
    projectLoaded: projectResolution.state === "loaded",
    projectState: projectResolution.state,
  };
  // WHY: any error in any loaded layer fails the whole effective config so a
  // partially merged map can never activate.
  if (diagnostics.some((diagnostic) => diagnostic.level === "error")) {
    return result;
  }
  const prefix = globalLayer?.prefix;
  const timeoutMs = globalLayer?.timeoutMs ?? defaultsLayer?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const { bindings, projectKeys } = mergeBindings(globalLayer, projectResolution.layer);
  if (prefix === undefined || bindings.size === 0) {
    // WHY: inert is the safe default; absence of a full map is not an error.
    return result;
  }
  result.config = { prefix, timeoutMs, bindings, projectKeys };
  return result;
}
