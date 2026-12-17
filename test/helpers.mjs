import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const CLI = join(HERE, "..", "skills", "dry-check", "scripts", "dry-check.mjs");
export const FAKE_CLAUDE = join(HERE, "fake-claude.mjs");

export function typescriptDir() {
  if (process.env.DRY_CHECK_TEST_TYPESCRIPT) return process.env.DRY_CHECK_TEST_TYPESCRIPT;
  try {
    return dirname(createRequire(join(HERE, "..", "package.json")).resolve("typescript/package.json"));
  } catch {
    return null;
  }
}

export const NO_TS = "TypeScript is not installed for the tests: run npm install in the plugin folder or set DRY_CHECK_TEST_TYPESCRIPT to a typescript package folder";

export function makeFixture(name = "basic") {
  const tmp = mkdtempSync(join(tmpdir(), "dry-check-test-"));
  const repo = join(tmp, "repo");
  cpSync(join(HERE, "fixtures", name), repo, { recursive: true });
  cpSync(typescriptDir(), join(repo, "node_modules", "typescript"), { recursive: true });
  return { tmp, repo, out: join(tmp, "out") };
}

export function runCli(args, env = {}) {
  const p = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: { ...process.env, ...env }, timeout: 600000 });
  let json = null;
  try {
    json = JSON.parse(p.stdout);
  } catch {
    json = null;
  }
  return { code: p.status, json, stdout: p.stdout, stderr: p.stderr };
}

export function contentSnapshot(root) {
  const out = {};
  const walk = (rel) => {
    for (const d of readdirSync(join(root, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isDirectory()) { if (d.name !== "node_modules") walk(r); } else out[r] = createHash("sha1").update(readFileSync(join(root, r))).digest("hex");
    }
  };
  walk("");
  return out;
}

export const readLines = (p) => (existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
