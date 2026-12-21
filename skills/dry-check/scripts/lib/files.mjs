import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { UserError } from "./io.mjs";
import { runProcess } from "./procs.mjs";

export const CODE_EXT = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];
export const DEFAULT_TESTS = ".test.,.spec.,/test/,/tests/,__tests__,__mocks__,/fixtures/";
export const MAX_FILE_BYTES = 1_000_000;

const DTS = /\.d\.[cm]?ts$/;
const TS_SOURCE = /\.[cm]?tsx?$/;
const AGENT_DIR = /^\.claude$/i;
const AGENT_FILE = /^(claude.*\.md|\.mcp\.json)$/i;

export const isAgentConfig = (f) => {
  const parts = f.split("/");
  return parts.slice(0, -1).some((p) => AGENT_DIR.test(p)) || AGENT_DIR.test(parts.at(-1)) || AGENT_FILE.test(parts.at(-1));
};

export const isDeclaration = (f) => DTS.test(f);
export const isCodeFile = (f) => CODE_EXT.some((x) => f.endsWith(x)) && !f.endsWith(".min.js");
export const isTsFile = (f) => TS_SOURCE.test(f);

export const compareNames = (a, b) => {
  const A = a.toUpperCase(), B = b.toUpperCase();
  if (A !== B) return A < B ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
};

export const comparePaths = (a, b) => {
  const x = a.split("/"), y = b.split("/");
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const c = compareNames(x[i], y[i]);
    if (c) return c;
  }
  return x.length - y.length;
};

export function gitInvocation(args, base = process.env) {
  return {
    args: ["--no-pager", "-c", "core.fsmonitor=false", "-c", "diff.external=", "-c", "log.showSignature=false", "-c", "protocol.allow=never", ...args],
    env: { ...base, GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_PROTOCOL_FROM_USER: "0", GIT_ALLOW_PROTOCOL: "", GIT_LITERAL_PATHSPECS: "1" },
  };
}

export const runGit = (cwd, args, options = {}) => {
  const g = gitInvocation(args);
  return spawnSync("git", g.args, { cwd, encoding: "utf8", env: g.env, ...options });
};

export const runGitAsync = (cwd, args, timeoutMs) => {
  const g = gitInvocation(args);
  return runProcess("git", g.args, { cwd, env: g.env, timeoutMs });
};

export function isGitWorkTree(root) {
  const p = runGit(root, ["rev-parse", "--is-inside-work-tree"]);
  return p.status === 0 && p.stdout.trim() === "true";
}

export function isInside(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function gitFiles(root) {
  const p = runGit(root, ["ls-files", "-co", "--exclude-standard", "-z"], { maxBuffer: 1 << 30 });
  if (p.status !== 0) throw new UserError(`git ls-files failed in ${root}: ${p.stderr}`);
  return [...new Set(p.stdout.split("\0").filter(Boolean))];
}

export function walkTree(root, skipDir = () => false) {
  const out = [];
  const walk = (rel) => {
    for (const d of readdirSync(join(root, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (d.isSymbolicLink()) continue;
      if (d.isFile()) out.push(r);
      else if (d.isDirectory() && !skipDir(d.name)) walk(r);
    }
  };
  walk("");
  return out;
}

function linkFreeDirs(root) {
  const known = new Map();
  const free = (rel) => {
    if (!rel) return true;
    if (!known.has(rel)) {
      const i = rel.lastIndexOf("/");
      known.set(rel, free(i < 0 ? "" : rel.slice(0, i)) && !lstatSync(join(root, rel)).isSymbolicLink());
    }
    return known.get(rel);
  };
  return (f) => free(f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "");
}

export function listFiles(root, mode = isGitWorkTree(root) ? "git" : "walk") {
  const raw = mode === "git" ? gitFiles(root) : walkTree(root, (name) => name === "node_modules" || name.startsWith("."));
  const dirFree = linkFreeDirs(root);
  const files = raw.filter((f) => !f.split("/").includes("node_modules")).filter((f) => {
    try {
      return lstatSync(join(root, f)).isFile() && dirFree(f);
    } catch {
      return false;
    }
  });
  return { mode, files: files.sort(comparePaths) };
}

export function statHash(root, files, seed = "") {
  const h = createHash("sha1").update(`${seed}\n`);
  for (const f of files) {
    const st = statSync(join(root, f));
    h.update(`${f}\0${st.size}\0${st.mtimeMs}\n`);
  }
  return h.digest("hex");
}

export function targetContext({ root: rootArg, src, tests }) {
  const root = resolve(rootArg);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new UserError(`not a directory: ${root}`);
  const { mode, files } = listFiles(root);
  const srcRoot = (src ?? (existsSync(join(root, "src")) && statSync(join(root, "src")).isDirectory() ? "src" : ".")).replace(/\\/g, "/").replace(/\/+$/, "") || ".";
  const testList = (tests ?? DEFAULT_TESTS).split(",").filter(Boolean);
  const isTest = (f) => testList.some((t) => `/${f}`.includes(t));
  const inSrc = (f) => srcRoot === "." || f.startsWith(`${srcRoot}/`);
  const small = (f) => statSync(join(root, f)).size <= MAX_FILE_BYTES;
  const code = files.filter((f) => inSrc(f) && isCodeFile(f) && small(f));
  return {
    root, srcRoot, listing: mode, files, tests: testList.join(","), isTest,
    sources: ({ declarations, tests: withTests }) => code.filter((f) => (declarations || !isDeclaration(f)) && (withTests || !isTest(f))),
  };
}
