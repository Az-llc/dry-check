import { readFileSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { appendJsonl, readJsonl, round } from "./io.mjs";
import { killAllChildren, runProcess } from "./procs.mjs";

const LOGIN_ENV = new Set([
  "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "ANTHROPIC_VERTEX_PROJECT_ID", "CLAUDE_CODE_GIT_BASH_PATH",
]);

export const NO_EFFORT = "none";
export const BUDGET_HIT = "error_max_budget_usd";
export const AGENT_SETTINGS = { disableAllHooks: true };
export const SETTINGS_FILE = "dry-check-agent-settings.json";

export const withoutAgentEnv = (base, keep = new Set()) => Object.fromEntries(Object.entries(base).filter(([k]) => !/^(CLAUDE|ANTHROPIC)/i.test(k) || keep.has(k.toUpperCase())));

export function isolatedEnv(base = process.env) {
  const env = withoutAgentEnv(base, LOGIN_ENV);
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  env.CLAUDE_CODE_DISABLE_CLAUDE_MDS = "1";
  return env;
}

export function writeAgentSettings(dir) {
  const path = join(dir, SETTINGS_FILE);
  writeFileSync(path, JSON.stringify(AGENT_SETTINGS));
  return path;
}

export function claudeArgs(model, effort, settingsPath, extra = []) {
  return [
    "-p", "--model", model, ...(effort === NO_EFFORT ? [] : ["--effort", effort]),
    "--setting-sources", "project,local", "--settings", settingsPath, "--strict-mcp-config", "--disable-slash-commands",
    "--output-format", "json", "--no-session-persistence", ...extra,
  ];
}

const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

export function findOnPath(name, pathVar = process.env.PATH ?? "") {
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const raw of pathVar.split(delimiter)) {
    const dir = raw.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const x of exts) if (isFile(join(dir, name + x))) return join(dir, name + x);
  }
  return null;
}

const NPM_SHIM = /"%_prog%"\s+"%dp0%\\([^"%]+\.[cm]?js)"\s+%\*\s*$/im;

export function shimScript(cmdPath) {
  let text;
  try {
    text = readFileSync(cmdPath, "utf8");
  } catch {
    return null;
  }
  const m = NPM_SHIM.exec(text);
  if (!m) return null;
  const js = join(dirname(cmdPath), m[1]);
  return isFile(js) ? js : null;
}

export function command(args, bin = process.env.DRY_CHECK_CLAUDE_BIN || findOnPath("claude")) {
  if (!bin) throw new Error("the claude CLI was not found on PATH; install Claude Code or set DRY_CHECK_CLAUDE_BIN to its executable");
  if (/\.[cm]?js$/i.test(bin)) return { file: process.execPath, args: [bin, ...args] };
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    const js = shimScript(bin);
    if (!js) throw new Error(`${bin} is not a plain npm shim that dry-check can run without a shell; set DRY_CHECK_CLAUDE_BIN to claude.exe or to the CLI's .js entry`);
    return { file: process.execPath, args: [js, ...args] };
  }
  return { file: bin, args };
}

export async function runClaude({ args, prompt, cwd, timeoutMs }) {
  const c = command(args);
  const p = await runProcess(c.file, c.args, { cwd, env: isolatedEnv(), input: prompt, timeoutMs });
  let json = {};
  try {
    json = JSON.parse(p.stdout);
  } catch {
    json = {};
  }
  const cost = json.total_cost_usd != null && Number.isFinite(Number(json.total_cost_usd)) ? Number(json.total_cost_usd) : null;
  return { json, stdout: p.stdout, stderr: p.stderr, code: p.code, timedOut: p.timedOut, spawnError: p.spawnError, cost, result: typeof json.result === "string" ? json.result : "" };
}

export const unknownCost = (r) => r.cost == null && !r.spawnError && (r.timedOut || r.code !== 0);

export class Spend {
  constructor(ledgerPath, capUsd) {
    this.path = ledgerPath;
    this.cap = capUsd;
    this.rows = readJsonl(ledgerPath);
    this.spent = this.rows.reduce((a, r) => a + (r.cost || 0), 0);
    this.reserved = 0;
    this.leases = new Set();
    this.capped = false;
    this.stopped = false;
    this.waiters = [];
  }

  answered(stage, match = {}) {
    return this.rows.filter((r) => r.stage === stage && !r.failed && !r.estimated && r.cost > 0 && Object.entries(match).every(([k, v]) => r[k] === v));
  }

  typical(stage, fallback, match) {
    const own = this.answered(stage, match);
    return own.length ? own.reduce((a, r) => a + r.cost, 0) / own.length : fallback;
  }

  async take(stage, { maxUsd, typical, match }, halted = () => false) {
    for (;;) {
      if (this.capped || this.stopped || halted()) return null;
      const free = this.cap - this.spent - this.reserved;
      const need = Math.min(maxUsd, 2 * this.typical(stage, typical, match));
      if (free >= need) {
        const lease = { stage, budget: Math.min(maxUsd, free), clamped: free < maxUsd };
        this.reserved += lease.budget;
        this.leases.add(lease);
        return lease;
      }
      if (!this.leases.size) {
        this.capped = true;
        return null;
      }
      await new Promise((resolve) => this.waiters.push(resolve));
    }
  }

  settle(lease, row, r) {
    if (!this.leases.delete(lease)) return;
    const estimated = !r || unknownCost(r);
    const cost = estimated ? lease.budget : r.cost ?? 0;
    this.record({ ...row, stage: lease.stage, cost, failed: !r || callFailed(r), ...(estimated ? { estimated: true } : {}) });
    this.reserved -= lease.budget;
    for (const w of this.waiters.splice(0)) w();
  }

  settleAllAsEstimated(reason) {
    this.stopped = true;
    for (const lease of [...this.leases]) this.settle(lease, { item: null, note: reason }, null);
  }

  record(row) {
    const r = { at: new Date().toISOString(), ...row, cost: round(row.cost || 0, 6) };
    this.rows.push(r);
    this.spent += r.cost;
    appendJsonl(this.path, r);
  }
}

const NOT_RUN = { json: {}, stdout: "", stderr: "", code: null, timedOut: false, spawnError: "not started", cost: 0, result: "" };

export async function paidCall(spend, { stage, maxUsd, typical, match = {}, item, model, effort, args, prompt, cwd, timeoutMs }, halted = () => false) {
  const text = await prompt;
  const lease = await spend.take(stage, { maxUsd, typical, match }, halted);
  if (!lease) return null;
  let r = NOT_RUN;
  try {
    r = await runClaude({ args: [...args, "--max-budget-usd", lease.budget.toFixed(4)], prompt: text, cwd, timeoutMs });
  } finally {
    spend.settle(lease, { item, model, effort, ...match }, r);
  }
  return { ...r, budgetHit: r.json.subtype === BUDGET_HIT, clamped: lease.clamped };
}

export async function pool(items, workers, fn, spend, stop = () => false) {
  let i = 0, error = null;
  const lane = async (_, slot) => {
    while (!error && !spend.capped && !spend.stopped && !stop() && i < items.length) {
      try {
        await fn(items[i++], slot);
      } catch (e) {
        if (!error) {
          error = e;
          spend.stopped = true;
          killAllChildren();
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(workers, items.length)) }, lane));
  if (error) throw error;
}

export async function inRounds(rounds, todoOf, run) {
  for (let k = 0; k < rounds; k++) {
    const todo = todoOf();
    if (!todo.length) return;
    if ((await run(todo)) === false) return;
  }
}

export const callFailed = (r) => r.timedOut || r.code !== 0 || r.json.is_error === true;

export const failureText = (r) => (r.timedOut ? "timed out" : `${r.result || ""}\n${(r.json.errors ?? []).join("\n")}\n${r.stderr || ""}`.trim().slice(-500));
