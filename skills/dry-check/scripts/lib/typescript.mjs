import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { isInside } from "./files.mjs";
import { UserError } from "./io.mjs";
import { runProcess } from "./procs.mjs";

export const GENERATED_CONFIG = "dry-check.jsconfig.json";
export const TSC_TIMEOUT_MS = 15 * 60 * 1000;
export const PARSER_DIR = join(tmpdir(), "dry-check", "typescript5");
export const PARSER_INSTALL = `npm install --prefix "${PARSER_DIR}" --no-save --ignore-scripts typescript@5`;
export const PARSER_FLAG = `--typescript "${join(PARSER_DIR, "node_modules", "typescript")}"`;
export const INSTALL_HINT = "npm ci --ignore-scripts (or pnpm install --frozen-lockfile --ignore-scripts, or yarn install --frozen-lockfile --ignore-scripts)";

const toRel = (root, p) => relative(root, resolve(p)).split(sep).join("/");

function packageInfo(dir) {
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    if (pkg.name !== "typescript") return null;
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.tsc;
    return { dir, version: pkg.version, tsc: bin ? join(dir, bin) : null };
  } catch {
    return null;
  }
}

export function classicApi(dir) {
  try {
    const ts = createRequire(join(dir, "package.json"))(dir);
    return typeof ts?.createSourceFile === "function" && typeof ts?.getParsedCommandLineOfConfigFile === "function" ? ts : null;
  } catch {
    return null;
  }
}

export const missingTypeScriptMessage = (root) =>
  `TypeScript was not found in ${join(root, "node_modules")} (the repository's own "typescript" package runs the type check). ` +
  `Install the repository's dependencies first, without running their install scripts: ${INSTALL_HINT}. ` +
  "If the repository does not depend on TypeScript, install it without changing package.json: npm install --no-save --ignore-scripts typescript";

export const noParserMessage = (info) =>
  `TypeScript ${info.version} in ${info.dir} has no classic compiler API (TypeScript 7 and later), which the scan stages need to parse the code; its tsc still runs the type check. ` +
  `Install TypeScript 5 for parsing outside the repository, without install scripts, then rerun the same command with ${PARSER_FLAG} added:\n${PARSER_INSTALL}`;

export function resolveTypeScript(root, override) {
  const repo = packageInfo(join(root, "node_modules", "typescript"));
  const given = override ? packageInfo(resolve(override)) : null;
  if (override && !given) throw new UserError(`--typescript ${override} is not a typescript package folder`, 2);
  if (!repo && !given) throw new UserError(missingTypeScriptMessage(root), 2);
  const parser = given ?? repo;
  const ts = classicApi(parser.dir);
  if (!ts) throw new UserError(noParserMessage(parser), 2);
  const checker = repo ?? given;
  if (!checker.tsc) throw new UserError(`the typescript package in ${checker.dir} has no tsc`, 2);
  return { parser: { ...parser, ts }, checker: { ...checker, source: repo ? "repository" : "--typescript" } };
}

export function missingDependencies(root) {
  const p = join(root, "package.json");
  if (!existsSync(p) || !lstatSync(p).isFile()) return [];
  let pkg;
  try {
    pkg = JSON.parse(readFileSync(p, "utf8"));
  } catch (e) {
    throw new UserError(`${p} is not valid JSON (${e.message})`, 2);
  }
  return Object.keys({ ...pkg?.dependencies, ...pkg?.devDependencies }).filter((n) => !existsSync(join(root, "node_modules", n, "package.json")));
}

export const missingDependenciesMessage = (root, missing) =>
  `${missing.length} dependencies of ${root} are not installed in its node_modules (${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", ..." : ""}), so a type check of a changed copy cannot tell a working change from a broken one. ` +
  `Install them first, without running their install scripts: ${INSTALL_HINT}. dry-check does not install anything itself.`;

export const uncoveredMessage = (plan) =>
  `${plan.uncovered.length} scanned source files are not covered by ${plan.config} (${plan.uncovered.slice(0, 5).join(", ")}${plan.uncovered.length > 5 ? ", ..." : ""}), so merges there would not be type-checked. ` +
  "Pass --tsconfig with a config that includes them, or --src with a folder the config covers.";

function readConfig(ts, root, config) {
  const read = new Set();
  const readFile = (p, enc) => {
    const text = ts.sys.readFile(p, enc);
    if (text !== undefined) read.add(resolve(p));
    return text;
  };
  const parsed = ts.getParsedCommandLineOfConfigFile(join(root, config), {}, { ...ts.sys, readFile, onUnRecoverableConfigFileDiagnostic: () => {} });
  return { parsed, read: [...read] };
}

export function planTypeCheck(ts, ctx, explicit) {
  let config = explicit;
  if (config && !existsSync(join(ctx.root, config))) throw new UserError(`--tsconfig ${config} does not exist under ${ctx.root}`, 2);
  if (!config) config = ["tsconfig.json", "jsconfig.json"].find((n) => existsSync(join(ctx.root, n)));
  if (!config) return { kind: "generated", config: GENERATED_CONFIG, args: [], extra_files: [], uncovered: [], label: "tsc with checkJs on a generated config (no tsconfig.json or jsconfig.json)" };
  const { parsed, read } = readConfig(ts, ctx.root, config);
  if (!parsed?.fileNames.length) {
    throw new UserError(`${config} includes no source files (a solution-style config with only "references"?). Pass --tsconfig with the project config that includes the code, for example --tsconfig src/tsconfig.json`, 2);
  }
  const rootReal = realpathSync(ctx.root);
  const outside = read.filter((p) => !isInside(ctx.root, p) || !isInside(rootReal, realpathSync(p)));
  if (outside.length) {
    throw new UserError(`${config} reads ${outside[0]}, outside ${ctx.root}. Merges are type-checked in a copy of the repository folder, which would not have that file. Rerun with --root at a folder that holds both (for a monorepo, its top folder) and --src set to the package's source folder.`, 2);
  }
  const nm = join(ctx.root, "node_modules");
  const listed = new Set(ctx.files);
  const extra = read.filter((p) => !isInside(nm, p)).map((p) => toRel(ctx.root, p)).filter((f) => !listed.has(f));
  const names = new Set(parsed.fileNames.map((p) => toRel(ctx.root, p)));
  const uncovered = ctx.sources({ declarations: false, tests: false }).filter((f) => !names.has(f));
  const kind = basename(config).startsWith("jsconfig") ? "jsconfig" : "tsconfig";
  const args = kind === "jsconfig" && !parsed.options.checkJs ? ["--checkJs", ...(parsed.options.allowJs ? [] : ["--allowJs"])] : [];
  const incremental = Boolean(parsed.options.incremental || parsed.options.composite);
  return { kind, config, args, incremental, extra_files: [...new Set(extra)], files: [...names], uncovered, label: `tsc --noEmit -p ${config}${args.length ? ` ${args.join(" ")}` : ""}` };
}

export const publicPlan = ({ uncovered, files, ...p }) => ({ ...p, uncovered: uncovered.length, uncovered_sample: uncovered.slice(0, 5) });

export function writeGeneratedConfig(dir, ctx, tsVersion) {
  const major = Number(String(tsVersion).split(".")[0]);
  const include = ctx.srcRoot === "." ? ["**/*"] : [`${ctx.srcRoot}/**/*`];
  writeFileSync(join(dir, GENERATED_CONFIG), JSON.stringify({
    compilerOptions: {
      allowJs: true, checkJs: true, noEmit: true, skipLibCheck: true, maxNodeModuleJsDepth: 0, jsx: "preserve", target: "es2022",
      module: "esnext", moduleResolution: major >= 5 ? "bundler" : "node",
    },
    include,
  }, null, 1));
}

const ERROR_LINE = /^(.+)\((\d+),(\d+)\): error (TS\d+): (.*)$/;
const GLOBAL_LINE = /^error (TS\d+): (.*)$/;

export function parseTscOutput(text) {
  const errors = [];
  for (const line of text.split(/\r?\n/)) {
    let m;
    if ((m = ERROR_LINE.exec(line))) errors.push({ file: m[1].replace(/\\/g, "/"), line: Number(m[2]), col: Number(m[3]), code: m[4], message: m[5] });
    else if ((m = GLOBAL_LINE.exec(line))) errors.push({ file: null, line: 0, col: 0, code: m[1], message: m[2] });
    else if (/^\s/.test(line) && line.trim() && errors.length) errors[errors.length - 1].message += `\n${line.trim()}`;
  }
  return errors;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const realForms = (dir) => {
  const forms = [dir];
  for (const real of [realpathSync, realpathSync.native]) {
    try {
      forms.push(real(dir));
    } catch {
      continue;
    }
  }
  return forms;
};

export function normalizePaths(text, dirs) {
  let out = text;
  for (const [dir, name] of dirs) {
    const forms = realForms(dir).flatMap((d) => [d, d.replace(/\\/g, "/")]).sort((a, b) => b.length - a.length);
    for (const form of new Set(forms)) {
      const flags = process.platform === "win32" ? "gi" : "g";
      out = out.replace(new RegExp(`${escapeRe(form)}[\\\\/]`, flags), name ? `${name}/` : "").replace(new RegExp(escapeRe(form), flags), name || ".");
    }
  }
  return out;
}

export const tscFailed = ({ error, signal, status }, errors) => error != null || signal != null || ![0, 1, 2].includes(status) || (status !== 0 && errors.length === 0);

const NATIVE_MAGIC = [[0x4d, 0x5a], [0x7f, 0x45, 0x4c, 0x46], [0xcf, 0xfa, 0xed, 0xfe], [0xca, 0xfe, 0xba, 0xbe]];

export function isNativeBinary(file) {
  const head = Buffer.alloc(4);
  try {
    const fd = openSync(file, "r");
    readSync(fd, head, 0, 4, 0);
    closeSync(fd);
  } catch {
    return false;
  }
  return NATIVE_MAGIC.some((m) => m.every((b, i) => head[i] === b));
}

export async function runTsc(tsc, plan, cwd, runDir) {
  const args = ["--noEmit", "-p", plan.config, "--pretty", "false", "--locale", "en", ...plan.args];
  if (plan.incremental) {
    const info = join(runDir, `${basename(cwd)}.tsbuildinfo`);
    rmSync(info, { force: true });
    args.push("--tsBuildInfoFile", info);
  }
  const [file, argv] = isNativeBinary(tsc) ? [tsc, args] : [process.execPath, [tsc, ...args]];
  const p = await runProcess(file, argv, { cwd, env: process.env, timeoutMs: TSC_TIMEOUT_MS });
  const out = normalizePaths(`${p.stdout}${p.stderr}`, [[cwd, ""], [runDir, "<run>"]]);
  const errors = parseTscOutput(out);
  const failed = tscFailed({ error: p.spawnError ?? (p.timedOut ? "timed out" : null), signal: p.signal, status: p.code }, errors);
  return { status: p.code, crashed: failed, out: out || String(p.spawnError ?? ""), errors };
}

const errorKey = (e) => `${e.file}\0${e.code}\0${e.message}`;

export function newErrors(baseline, after) {
  const left = new Map();
  for (const e of baseline) left.set(errorKey(e), (left.get(errorKey(e)) ?? 0) + 1);
  const out = [];
  for (const e of after) {
    const k = errorKey(e);
    if (left.get(k)) left.set(k, left.get(k) - 1);
    else out.push(e);
  }
  return out;
}

export const formatErrors = (errors) => errors.map((e) => {
  const message = e.message.replace(/\n/g, "\n  ");
  return e.file ? `${e.file}(${e.line},${e.col}): error ${e.code}: ${message}` : `error ${e.code}: ${message}`;
}).join("\n");
