import assert from "node:assert/strict";
import {
  chmodSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { hashOverlay } from "../src/overlay-policy.ts";
import {
  makeApproveContext,
  makeApproveEnv,
  startApprovedOverlaySession,
  writeAgentConfig,
} from "./extension-harness.ts";

// Approval flow: the only consent step, so every refusal path must leave the
// global config untouched and acceptance must pin exactly one entry.
test("approval dialog offers No first and lists commands instead of raw text", async () => {
  const env = makeApproveEnv();
  const { ctx, dialogs } = makeApproveContext(env.projectDir, undefined);
  await env.handler("allow-project", ctx);
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].options[0], "No");
  assert.ok(dialogs[0].title.includes("w -> /plan"));
  assert.ok(!dialogs[0].title.includes('"bindings"'));
  assert.equal(readFileSync(env.globalPath, "utf8"), env.before);
});

test("declining or dismissing approval writes nothing", async () => {
  for (const answer of ["No", undefined]) {
    const env = makeApproveEnv();
    const { ctx } = makeApproveContext(env.projectDir, answer);
    await env.handler("allow-project", ctx);
    assert.equal(readFileSync(env.globalPath, "utf8"), env.before, String(answer));
  }
});

test("accepting approval pins one entry and keeps the file mode", async () => {
  const env = makeApproveEnv();
  chmodSync(env.globalPath, 0o600);
  const { ctx, notifications } = makeApproveContext(env.projectDir, "Yes, approve");
  await env.handler("allow-project", ctx);
  await env.handler("allow-project", ctx);
  const written = JSON.parse(readFileSync(env.globalPath, "utf8"));
  assert.equal(written.projectOverlays.allow.length, 1);
  assert.equal(written.projectOverlays.allow[0].path, realpathSync.native(env.projectDir));
  assert.equal(
    written.projectOverlays.allow[0].sha256,
    hashOverlay(readFileSync(join(env.projectDir, ".pi", "pi-prefix.json"))),
  );
  assert.equal(written.prefix, "ctrl+x");
  assert.equal(statSync(env.globalPath).mode & 0o777, 0o600);
  assert.deepEqual(
    readdirSync(env.agentDir).filter((name) => name.endsWith(".tmp")),
    [],
  );
  assert.ok(notifications.some((n) => n.message.includes("approved")));
});

test("approval is refused without the interactive UI or project trust", async () => {
  for (const overrides of [{ hasUI: false }, { mode: "rpc" }, { mode: "print" }, { isProjectTrusted: () => false }]) {
    const env = makeApproveEnv();
    const { ctx, dialogs, notifications } = makeApproveContext(env.projectDir, "Yes, approve", overrides);
    await env.handler("allow-project", ctx);
    assert.equal(dialogs.length, 0, JSON.stringify(overrides));
    assert.ok(
      notifications.some((n) => n.type === "error"),
      JSON.stringify(overrides),
    );
    assert.equal(readFileSync(env.globalPath, "utf8"), env.before);
  }
});

test("approval refuses an unparsable global config and invalid overlays", async () => {
  const broken = makeApproveEnv();
  writeFileSync(broken.globalPath, "{ not json");
  const first = makeApproveContext(broken.projectDir, "Yes, approve");
  await broken.handler("allow-project", first.ctx);
  assert.equal(first.dialogs.length, 0);
  assert.equal(readFileSync(broken.globalPath, "utf8"), "{ not json");

  for (const overlay of [
    { bindings: { w: { command: "/plan now", submit: true } } },
    { bindings: { w: { command: "/pi-prefix", submit: true } } },
    { prefix: "ctrl+y" },
  ]) {
    const env = makeApproveEnv(overlay);
    const { ctx, dialogs } = makeApproveContext(env.projectDir, "Yes, approve");
    await env.handler("allow-project", ctx);
    assert.equal(dialogs.length, 0, JSON.stringify(overlay));
    assert.equal(readFileSync(env.globalPath, "utf8"), env.before);
  }
});

test("a symlinked project directory approves its real path", async () => {
  const env = makeApproveEnv();
  const link = `${env.projectDir}-link`;
  symlinkSync(env.projectDir, link);
  const { ctx } = makeApproveContext(link, "Yes, approve");
  await env.handler("allow-project", ctx);
  const written = JSON.parse(readFileSync(env.globalPath, "utf8"));
  assert.equal(written.projectOverlays.allow[0].path, realpathSync.native(env.projectDir));
});

test("active project overlay notice names each key's command", () => {
  const harness = startApprovedOverlaySession();
  const notice = harness.notifications.find((n) => n.message.includes("project overlay active"));
  assert.ok(notice);
  assert.ok(notice.message.includes("w -> /plan"));
  assert.equal(notice.type, "warning");
});

test("approval refuses device, FIFO and oversized overlays without hanging", async () => {
  for (const target of ["/dev/zero", "/dev/stdin"]) {
    const env = makeApproveEnv();
    const overlayPath = join(env.projectDir, ".pi", "pi-prefix.json");
    rmSync(overlayPath);
    symlinkSync(target, overlayPath);
    const { ctx, dialogs, notifications } = makeApproveContext(env.projectDir, "Yes, approve");
    await env.handler("allow-project", ctx);
    assert.equal(dialogs.length, 0, target);
    assert.ok(
      notifications.some((n) => n.type === "error" && n.message.includes("not approvable")),
      target,
    );
    assert.equal(readFileSync(env.globalPath, "utf8"), env.before);
  }
});

test("approval refuses a key the user removed with null", async () => {
  const env = makeApproveEnv();
  writeAgentConfig(env.agentDir, { prefix: "ctrl+x", bindings: { w: null } });
  const before = readFileSync(env.globalPath, "utf8");
  const { ctx, dialogs } = makeApproveContext(env.projectDir, "Yes, approve");
  await env.handler("allow-project", ctx);
  assert.equal(dialogs.length, 0);
  assert.equal(readFileSync(env.globalPath, "utf8"), before);
});

test("approval refuses global configs it cannot safely update", async () => {
  for (const text of [
    "[]",
    '{"projectOverlays": []}',
    '{"projectOverlays": {"allow": {}}}',
    '{"prefix": "ctrl+x", "timeoutMs": 0}',
  ]) {
    const env = makeApproveEnv();
    writeFileSync(env.globalPath, text);
    const { ctx, dialogs } = makeApproveContext(env.projectDir, "Yes, approve");
    await env.handler("allow-project", ctx);
    assert.equal(dialogs.length, 0, text);
    assert.equal(readFileSync(env.globalPath, "utf8"), text);
  }
});

test("approval aborts when either file changes during review", async () => {
  for (const change of ["overlay", "global"]) {
    const env = makeApproveEnv();
    const overlayPath = join(env.projectDir, ".pi", "pi-prefix.json");
    const { ctx } = makeApproveContext(env.projectDir, "Yes, approve");
    const ui = ctx.ui as { select: (t: string, o: string[]) => Promise<string> };
    ui.select = async () => {
      if (change === "overlay") writeFileSync(overlayPath, '{"bindings":{"w":{"command":"/other","submit":true}}}');
      else writeFileSync(env.globalPath, '{"prefix":"ctrl+y"}');
      return "Yes, approve";
    };
    await env.handler("allow-project", ctx);
    const global = readFileSync(env.globalPath, "utf8");
    assert.ok(!global.includes("projectOverlays"), change);
  }
});

test("approval keeps a symlinked global config a symlink", async () => {
  const env = makeApproveEnv();
  const realFile = join(env.agentDir, "..", "dotfiles-pi-prefix.json");
  renameSync(env.globalPath, realFile);
  symlinkSync(realFile, env.globalPath);
  const { ctx } = makeApproveContext(env.projectDir, "Yes, approve");
  await env.handler("allow-project", ctx);
  assert.ok(lstatSync(env.globalPath).isSymbolicLink());
  assert.ok(readFileSync(realFile, "utf8").includes("projectOverlays"));
});

test("prefix conflict leaves no project marker in the status line", () => {
  const harness = startApprovedOverlaySession({ "app.model.select": "ctrl+x" });
  assert.equal(harness.shortcuts.length, 0);
  assert.equal(harness.statuses.at(-1)?.[1], undefined);
});
