import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const prompt = readFileSync(0, "utf8");
const cost = Number(process.env.FAKE_CLAUDE_COST ?? "0.01");
const kind = args.includes("--system-prompt") ? "judge" : args.includes("--permission-mode") ? (prompt.startsWith("Earlier you were given") ? "fix" : "merge") : "rot";
const claudeVars = Object.keys(process.env).filter((k) => /^(CLAUDE|ANTHROPIC)/i.test(k)).sort();
const agentFiles = [];
const walk = (dir, rel) => {
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${d.name}` : d.name;
    if (/^(\.claude|claude.*\.md|\.mcp\.json)$/i.test(d.name)) agentFiles.push(r);
    if (d.isDirectory() && d.name !== "node_modules") walk(join(dir, d.name), r);
  }
};
if (kind !== "judge" && kind !== "rot") walk(process.cwd(), "");
const nodeModules = existsSync(join(process.cwd(), "node_modules", "typescript", "package.json"));
const settingsAt = args.indexOf("--settings");
const hooksDisabled = settingsAt >= 0 && JSON.parse(readFileSync(args[settingsAt + 1], "utf8")).disableAllHooks === true;
if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ kind, args, cwd: process.cwd(), claudeVars, agentFiles, nodeModules, hooksDisabled }) + "\n");

const counter = process.env.FAKE_COUNTER;
const nth = counter ? Number(existsSync(counter) ? readFileSync(counter, "utf8") : "0") + 1 : 0;
if (counter) writeFileSync(counter, String(nth));
if (kind === "judge" && nth && nth <= Number(process.env.FAKE_FAIL_FIRST ?? "0")) {
  process.stderr.write("transient failure");
  process.exit(1);
}

const reply = (result) => process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result, total_cost_usd: cost }));
const mentions = (locs) => locs.split("|").every((l) => prompt.includes(l));
const planted = mentions(process.env.FAKE_PLANTED ?? "src/orders.ts:8-16|src/invoices.ts:5-13");
const constants = mentions(process.env.FAKE_SAME ?? "src/orders.ts:6-6|src/invoices.ts:3-3");

if (process.env.FAKE_BUDGET_HIT && kind === "judge" && mentions(process.env.FAKE_BUDGET_HIT)) {
  process.stdout.write(JSON.stringify({ type: "result", subtype: "error_max_budget_usd", is_error: true, errors: ["Reached maximum budget"], total_cost_usd: cost }));
} else if (kind === "judge") {
  reply(JSON.stringify({ id: 1, verdict: planted ? "related" : constants ? "same" : "unrelated", what: planted ? "order total rule" : constants ? "retry limit" : "" }));
} else if (kind === "merge") {
  const places = [...prompt.matchAll(/^([AB]): (.+):(\d+)-(\d+)$/gm)].map((m) => ({ file: m[2], start: Number(m[3]) }));
  if (planted) {
    for (const p of places.sort((x, y) => y.start - x.start)) {
      const path = join(process.cwd(), p.file);
      const lines = readFileSync(path, "utf8").split("\n");
      lines.splice(p.start - 1, 0, process.env.FAKE_MERGE_BREAK ? "const broken: number = \"x\";" : "// uses the shared total");
      writeFileSync(path, lines.join("\n"));
    }
    reply(`Merged.\n${JSON.stringify({ merged: true, shared: "src/total.ts sharedTotal", why: "same order total" })}`);
  } else reply(JSON.stringify({ merged: false, shared: "", why: "idiom only" }));
} else if (kind === "fix") {
  if (process.env.FAKE_FIX_FAIL) {
    process.stderr.write("fix call failed");
    process.exit(1);
  }
  reply(JSON.stringify({ merged: false, shared: "", why: "cannot fix" }));
} else if (kind === "rot") {
  if (/retry limit/.test(prompt)) reply(JSON.stringify({ keep: false, drop_reason: "external-spec", rule: "retry limit", reason: "fixed by the server", breaks: "", risk: "low", must_change: [] }));
  else reply(`Reasoning.\n${JSON.stringify({ keep: true, drop_reason: "", rule: "order total with member discount and tax", reason: "two totals must agree", breaks: "invoices and orders disagree on the amount", risk: "high", must_change: ["P1", "P2"] })}`);
}
