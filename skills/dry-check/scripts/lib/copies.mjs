import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { comparePaths, isCodeFile, walkTree } from "./files.mjs";
import { readJson, UserError, writeJson } from "./io.mjs";
import { formatErrors, GENERATED_CONFIG, runTsc, writeGeneratedConfig } from "./typescript.mjs";
import { copyable, copyFiles, copyNodeModules, DISK_SHARE, freeBytes, measureNodeModules, RM_OPTIONS, WORK_BASE } from "./workspace.mjs";

function foldersIn(dir, visit = () => {}) {
  const out = [];
  const walk = (rel) => {
    for (const d of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${d.name}` : d.name;
      if (visit(d, r) === false || d.isSymbolicLink() || !d.isDirectory() || d.name === "node_modules") continue;
      out.push(r);
      walk(r);
    }
  };
  walk("");
  return out;
}

// The copy holds no links outside node_modules, so any link there was made by the code that ran, and writing or deleting through it would reach files outside the copy.
function removeStrays(dir, files, folders) {
  foldersIn(dir, (d, r) => {
    const path = join(dir, r);
    if (d.isSymbolicLink()) unlinkSync(path);
    else if (d.isDirectory()) {
      if (d.name === "node_modules" || folders.has(r)) return true;
      rmSync(path, RM_OPTIONS);
    } else if (!files.has(r)) rmSync(path, RM_OPTIONS);
    return false;
  });
}

// The tests can leave a hard link to a copied file outside the copy; without the removal the write would go through it.
export function replaceFile(path, text) {
  const { mode } = statSync(path);
  rmSync(path, RM_OPTIONS);
  writeFileSync(path, text, { mode });
}

export function repositoryCopies(ctx, plan, checker) {
  const copied = new Set([...ctx.files, ...plan.extra_files].filter(copyable));
  const guarded = plan.kind === "generated" ? [] : [plan.config, ...plan.extra_files].filter((f) => copied.has(f));
  const filesIn = (dir) => walkTree(dir, (name) => name === "node_modules").filter((f) => f !== GENERATED_CONFIG);
  const writeConfig = (dir) => { if (plan.kind === "generated") writeGeneratedConfig(dir, ctx, checker.version); };
  const changedFiles = (dir) => {
    const inCopy = new Set(filesIn(dir));
    const out = [];
    for (const f of inCopy) {
      if (!copied.has(f) && !isCodeFile(f)) continue;
      if (!copied.has(f) || !readFileSync(join(ctx.root, f)).equals(readFileSync(join(dir, f)))) out.push(f);
    }
    for (const f of copied) if (!inCopy.has(f)) out.push(f);
    return out.sort(comparePaths);
  };
  const foldersOf = new Map();
  const strayFiles = (dir) => filesIn(dir).filter((f) => !copied.has(f));
  return {
    copied, changedFiles, strayFiles,
    create: async (dir, options) => {
      await copyFiles(ctx.root, [...copied], dir);
      const nm = await copyNodeModules(ctx.root, dir, options);
      writeConfig(dir);
      foldersOf.set(dir, new Set(foldersIn(dir)));
      return nm;
    },
    restoreConfig: async (dir) => {
      for (const f of guarded) await copyFile(join(ctx.root, f), join(dir, f));
      writeConfig(dir);
    },
    restoreFiles: async (dir) => {
      const folders = foldersOf.get(dir);
      removeStrays(dir, new Set([...copied, GENERATED_CONFIG]), folders);
      for (const f of folders) mkdirSync(join(dir, f), { recursive: true });
      for (const f of changedFiles(dir)) {
        // Without the removal, a hard link the tests made to the file would carry the write out of the copy.
        rmSync(join(dir, f), RM_OPTIONS);
        await copyFile(join(ctx.root, f), join(dir, f));
      }
    },
  };
}

export async function typeBaseline({ ctx, plan, checker, dir, runDir, path }) {
  if (path && existsSync(path)) {
    const b = readJson(path);
    if (b.check === ctx.checkKey) return b;
  }
  const r = await runTsc(checker.tsc, plan, dir, runDir);
  if (r.crashed) throw new UserError(`the type check could not run on an unchanged copy (exit ${r.status}):\n${r.out.slice(-2000)}`, 2);
  const global = r.errors.filter((e) => !e.file);
  if (global.length) throw new UserError(`the type check fails on an unchanged copy with configuration errors, so it cannot tell a working change from a broken one:\n${formatErrors(global).slice(0, 2000)}\nPass --tsconfig with a config that works from a copy of the repository.`, 2);
  const b = { check: ctx.checkKey, config: plan.config, typescript: checker.version, errors: r.errors, status: r.status };
  if (path) writeJson(path, b);
  return b;
}

const gb = (n) => `${(n / 1e9).toFixed(2)} GB`;

export function diskCheck(ctx, copies, { what, fix }) {
  const nm = measureNodeModules(ctx.root);
  const need = nm.bytes * copies;
  const free = freeBytes(WORK_BASE) ?? freeBytes(dirname(WORK_BASE));
  if (free != null && need > DISK_SHARE * free) {
    throw new UserError(`${what} copies node_modules (${gb(nm.bytes)}) ${copies === 1 ? "once" : `${copies} times`} into ${WORK_BASE}, ${gb(need)} in all, but only ${gb(free)} are free there. ${fix} to a disk with more room.`, 2);
  }
}
