import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statfsSync } from "node:fs";
import { copyFile, lstat, mkdir, readdir, realpath, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { isAgentConfig, isGitWorkTree, isInside, listFiles, runGit, statHash } from "./files.mjs";
import { UserError } from "./io.mjs";
import { killAllChildren } from "./procs.mjs";

export const WORK_BASE = join(tmpdir(), "dry-check-work");
export const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 };
export const DISK_SHARE = 0.8;
const IO_PARALLEL = 64;
const SECRET_FILE = /^(\.env.*|\.npmrc$)/i;

const liveDirs = new Set();

export function createWorkDir(root, prefix) {
  mkdirSync(WORK_BASE, { recursive: true });
  const dir = mkdtempSync(join(WORK_BASE, prefix));
  liveDirs.add(dir);
  if (isInside(root, dir) || isGitWorkTree(dir)) {
    removeWorkDir(dir);
    throw new UserError(`the work folder ${WORK_BASE} is inside ${isInside(root, dir) ? "the repository" : "a git work tree"}; set TMPDIR (TEMP on Windows) to a folder outside any repository`, 2);
  }
  return dir;
}

export function removeWorkDir(dir) {
  rmSync(dir, RM_OPTIONS);
  liveDirs.delete(dir);
}

export async function withWorkDir(root, prefix, fn, { onLeft = null } = {}) {
  const dir = createWorkDir(root, prefix);
  let result;
  try {
    result = await fn(dir);
  } catch (e) {
    killAllChildren();
    removeLiveWorkDirs();
    throw e;
  }
  try {
    removeWorkDir(dir);
  } catch (e) {
    if (!onLeft) throw e;
    onLeft(dir, e);
  }
  return result;
}

export function removeLiveWorkDirs() {
  for (const dir of [...liveDirs]) {
    try {
      removeWorkDir(dir);
    } catch {
      continue;
    }
  }
  return [...liveDirs];
}

export const copyable = (f) => !isAgentConfig(f) && !SECRET_FILE.test(f.split("/").at(-1));

function limiter(n) {
  let active = 0;
  const queue = [];
  return async (fn) => {
    while (active >= n) await new Promise((r) => queue.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

export async function copyFiles(root, files, dest) {
  const io = limiter(IO_PARALLEL);
  for (const d of new Set(files.map((f) => dirname(join(dest, f))))) mkdirSync(d, { recursive: true });
  await Promise.all(files.map((f) => io(() => copyFile(join(root, f), join(dest, f)))));
}

export async function copyNodeModules(root, dest, { fileLinks = false } = {}) {
  const from = join(root, "node_modules");
  const counts = { files: 0, bytes: 0, links: 0, links_skipped: 0 };
  if (!existsSync(from)) return counts;
  const io = limiter(IO_PARALLEL);
  const rootReal = await realpath(root), fromReal = await realpath(from);
  const links = [];
  const walk = async (src, dst) => {
    await mkdir(dst, { recursive: true });
    const entries = await io(() => readdir(src, { withFileTypes: true }));
    await Promise.all(entries.map(async (d) => {
      if (isAgentConfig(d.name) || SECRET_FILE.test(d.name)) return;
      const s = join(src, d.name), t = join(dst, d.name);
      if (d.isSymbolicLink()) {
        let target;
        try {
          target = await realpath(s);
        } catch {
          counts.links_skipped++;
          return;
        }
        const mapped = isInside(fromReal, target) ? join(dest, "node_modules", relative(fromReal, target))
          : isInside(rootReal, target) ? join(dest, relative(rootReal, target)) : null;
        const directory = (await lstat(target)).isDirectory();
        if (mapped && (directory || fileLinks)) links.push([mapped, t, directory]);
        else counts.links_skipped++;
      } else if (d.isDirectory()) await walk(s, t);
      else if (d.isFile()) {
        await io(async () => {
          await copyFile(s, t);
          const { size } = await lstat(t);
          counts.files++;
          counts.bytes += size;
        });
      }
    }));
  };
  await walk(from, join(dest, "node_modules"));
  for (const [target, path, directory] of links) {
    if (directory) {
      await mkdir(target, { recursive: true });
      await symlink(target, path, "junction");
    } else {
      try {
        await symlink(target, path, "file");
      } catch {
        counts.links_skipped++;
        continue;
      }
    }
    counts.links++;
  }
  return counts;
}

export function measureNodeModules(root) {
  const size = { files: 0, bytes: 0 };
  const walk = (dir) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (d.isDirectory()) walk(join(dir, d.name));
      else if (d.isFile()) { size.files++; size.bytes += lstatSync(join(dir, d.name)).size; }
    }
  };
  if (existsSync(join(root, "node_modules"))) walk(join(root, "node_modules"));
  return size;
}

export function stampTree(dir) {
  const h = createHash("sha1");
  const walk = (d, rel) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name), r = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(p, r);
      else {
        const st = lstatSync(p);
        h.update(`${r}\0${st.size}\0${st.mtimeMs}\0${e.isSymbolicLink()}\n`);
      }
    }
  };
  if (existsSync(dir)) walk(dir, "");
  return h.digest("hex");
}

export function freeBytes(dir) {
  try {
    const s = statfsSync(dir);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

export function treeFingerprint(root) {
  const head = isGitWorkTree(root) ? runGit(root, ["rev-parse", "HEAD"]).stdout ?? "" : "";
  return statHash(root, listFiles(root).files, head);
}
