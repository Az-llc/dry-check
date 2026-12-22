import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const prompt = readFileSync(0, "utf8");
const cost = Number(process.env.FAKE_CLAUDE_COST ?? "0.01");
const kind = args.includes("--system-prompt") ? "judge" : args.includes("acceptEdits") ? (prompt.startsWith("Earlier you were given") ? "fix" : "merge")
  : prompt.includes('{"groups":') ? "group" : prompt.includes('{"verdict":') ? "check" : "rot";
const claudeVars = Object.keys(process.env).filter((k) => /^(CLAUDE|ANTHROPIC)/i.test(k)).sort();
const agentFiles = [], envFiles = [];
const walk = (dir, rel) => {
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${d.name}` : d.name;
    if (/^(\.claude|claude.*\.md|\.mcp\.json)$/i.test(d.name)) agentFiles.push(r);
    if (/^\.env/i.test(d.name)) envFiles.push(r);
    if (d.isDirectory() && d.name !== "node_modules") walk(join(dir, d.name), r);
  }
};
if (["merge", "fix", "check"].includes(kind)) walk(process.cwd(), "");
const nodeModules = existsSync(join(process.cwd(), "node_modules", "typescript", "package.json"));
const hasSource = existsSync(join(process.cwd(), "src", "orders.ts"));
const historyPath = /are in (\.dry-check-history(?:-\d+)?\/\S+\.md)\./.exec(prompt)?.[1];
const history = kind === "check" && historyPath ? readFileSync(join(process.cwd(), historyPath), "utf8") : null;
const settingsAt = args.indexOf("--settings");
const hooksDisabled = settingsAt >= 0 && JSON.parse(readFileSync(args[settingsAt + 1], "utf8")).disableAllHooks === true;
if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ kind, args, cwd: process.cwd(), claudeVars, agentFiles, envFiles, nodeModules, hasSource, hooksDisabled, history }) + "\n");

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
} else if (process.env.FAKE_NO_ANSWER?.startsWith(`${kind}:`) && prompt.includes(process.env.FAKE_NO_ANSWER.slice(kind.length + 1))) {
  reply("no idea");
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
  if (/retry limit/.test(prompt) && !process.env.FAKE_KEEP_ALL) reply(JSON.stringify({ keep: false, differs_today: Boolean(process.env.FAKE_DIFFERS), differs: process.env.FAKE_DIFFERS ?? "", drop_reason: process.env.FAKE_DROP_REASON ?? "external-spec", rule: "retry limit", reason: "fixed by the server", breaks: "", risk: "low", must_change: [] }));
  else reply(`Reasoning.\n${JSON.stringify({ keep: true, drop_reason: "", rule: /retry limit/.test(prompt) ? "retry limit" : "order total with member discount and tax", reason: "two totals must agree", breaks: "invoices and orders disagree on the amount", risk: "high", must_change: ["P1", "P2"] })}`);
} else if (kind === "group") {
  if (process.env.FAKE_GROUP_FAIL) reply("no idea");
  else reply(JSON.stringify({ groups: [...prompt.matchAll(/^(F\d+) \| /gm)].map((m) => [m[1]]) }));
} else if (kind === "check") {
  const places = [...prompt.matchAll(/^### P\d+ (.+)$/gm)].map((m) => m[1]);
  const differs = (name) => (process.env.FAKE_DIVERGED ?? "").split(",").includes(name);
  const divergedIf = (name) => (differs(name) ? [{ places, difference: "rounding", scenario: "a member order" }] : []);
  const edits = JSON.parse(process.env.FAKE_EDITS ?? "{}");
  if (process.env.FAKE_CHECK_FAIL) reply("no idea");
  else if (/^- retry limit$/m.test(prompt)) reply(JSON.stringify({ verdict: "tests-catch", rule: "retry limit", reason: "a test pins it", breaks: "retries differ", risk: "medium", places, diverged: divergedIf("tests-catch"), edits: edits["tests-catch"] }));
  else reply(`Checked.\n${JSON.stringify({ verdict: "hazard", rule: "order total", reason: "two copies", breaks: "totals disagree", risk: "high", places, diverged: divergedIf("hazard"), edits: edits.hazard })}`);
}
