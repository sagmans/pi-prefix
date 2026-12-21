import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

test("pi manifest references existing extension and skill paths", () => {
  const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
    pi: { extensions: string[]; skills: string[] };
  };
  for (const extension of manifest.pi.extensions) {
    assert.ok(existsSync(join(packageRoot, extension)), `missing extension: ${extension}`);
  }
  for (const skill of manifest.pi.skills) {
    assert.ok(existsSync(join(packageRoot, skill)), `missing skill dir: ${skill}`);
  }
  assert.ok(existsSync(join(packageRoot, "skills", "pi-prefix", "SKILL.md")), "skill entrypoint missing");
});

test("packaged files match the exact allowlist", () => {
  const EXPECTED_PACK_FILES = new Set([
    "README.md",
    "SECURITY.md",
    "LICENSE",
    "defaults.json",
    "schema.json",
    "index.ts",
    "package.json",
    "skills/pi-prefix/SKILL.md",
    "src/config.ts",
    "src/config-schema.ts",
    "src/conflicts.ts",
    "src/overlay-policy.ts",
    "src/prefix-editor.ts",
    "src/project-approval.ts",
  ]);
  const packed: unknown = JSON.parse(
    execFileSync("npm", ["pack", "--dry-run", "--json"], {
      cwd: packageRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }),
  );
  // WHY: npm <=11 prints an array of pack manifests while npm 12 keys the
  // same manifest by package name; the gate must fail on content drift, not
  // on the developer's npm version.
  const manifest = Array.isArray(packed)
    ? (packed[0] as { files?: Array<{ path: string }> } | undefined)
    : Object.values(packed as Record<string, { files?: Array<{ path: string }> }>)[0];
  const actual = new Set((manifest?.files ?? []).map((file) => file.path));
  assert.deepEqual([...actual].sort(), [...EXPECTED_PACK_FILES].sort());
});

test("shipped defaults stay neutral", () => {
  const defaults = JSON.parse(readFileSync(join(packageRoot, "defaults.json"), "utf8"));
  assert.deepEqual(Object.keys(defaults).sort(), ["timeoutMs"]);
  assert.equal(typeof defaults.timeoutMs, "number");
});

test("schema.json is valid JSON with compilable patterns", () => {
  // WHY: editors silently ignore an unparsable schema, which hid a broken
  // escape in the key id pattern since the first release.
  const schema = JSON.parse(readFileSync(new URL("../schema.json", import.meta.url), "utf8"));
  const pattern = new RegExp(schema.definitions.keyId.pattern);
  for (const key of ["ctrl+\\", "shift+alt+p", "f9", "+"]) assert.ok(pattern.test(key), key);
  assert.ok(!pattern.test("ctrl+x+y"));
});
