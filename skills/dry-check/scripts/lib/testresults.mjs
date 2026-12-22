const TAP_HEADER = /^TAP version \d+\s*$/;
const TAP_RESULT = /^(\s*)(not )?ok\b(?:\s+\d+)?(?:\s+-)?\s*(.*)$/;
const TAP_SUBTEST = /^(\s*)# Subtest: (.*)$/;
const TAP_NOT_COUNTED = /(?<!\\)\s*#\s*(skip|todo)\b.*$/i;
const TAP_TIME = /(?<!\\)\s*#\s*time=\S+\s*$/;
const TAP_BLOCK_OPEN = /\s*\{\s*$/;
const JEST_REPORT_START = /\{\s*"(?:num[A-Z]\w*|testResults)"/g;
const NAME_SEPARATOR = " > ";

const unescapeTap = (s) => s.replace(/\\([\\#])/g, "$1").trim();

// One name can stand for several tests, and their order changes between runs, so results are counted per name.
function counter() {
  const results = new Map();
  const add = (name, status, extra = {}) => {
    const x = results.get(name) ?? { count: 0, passed: 0, failed: 0, ...extra };
    results.set(name, { ...x, count: x.count + 1, passed: x.passed + (status === "passed" ? 1 : 0), failed: x.failed + (status === "failed" ? 1 : 0) });
  };
  return { results, add };
}

function readTap(output, add) {
  const lines = output.split(/\r?\n/);
  const start = lines.findIndex((l) => TAP_HEADER.test(l));
  if (start < 0) return false;
  let parents = [], yamlEnd = null, afterResult = false;
  const leave = (indent) => { parents = parents.filter((x) => x.indent < indent); };
  for (const line of lines.slice(start)) {
    if (TAP_HEADER.test(line)) {
      parents = [];
      yamlEnd = null;
      afterResult = false;
      continue;
    }
    if (yamlEnd !== null) {
      if (line.trimEnd() === yamlEnd) yamlEnd = null;
      continue;
    }
    const yaml = afterResult && /^(\s+)---\s*$/.exec(line);
    afterResult = false;
    if (yaml) {
      yamlEnd = `${yaml[1]}...`;
      continue;
    }
    const subtest = TAP_SUBTEST.exec(line);
    if (subtest) {
      leave(subtest[1].length);
      parents.push({ indent: subtest[1].length, name: unescapeTap(subtest[2]) });
      continue;
    }
    const m = TAP_RESULT.exec(line);
    if (!m) continue;
    afterResult = true;
    const indent = m[1].length;
    const title = m[3].replace(TAP_BLOCK_OPEN, "").replace(TAP_TIME, "");
    const name = unescapeTap(title.replace(TAP_NOT_COUNTED, ""));
    leave(indent);
    add([...parents.map((x) => x.name), name].join(NAME_SEPARATOR), TAP_NOT_COUNTED.test(title) ? "skipped" : m[2] ? "failed" : "passed");
    if (TAP_BLOCK_OPEN.test(m[3])) parents.push({ indent, name });
  }
  return true;
}

function objectEnd(text, start) {
  let depth = 0, inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

export function jestReports(output) {
  const reports = [], start = new RegExp(JEST_REPORT_START);
  for (let m = start.exec(output); m; m = start.exec(output)) {
    const end = objectEnd(output, m.index);
    if (end < 0) continue;
    try {
      const x = JSON.parse(output.slice(m.index, end));
      if (!Array.isArray(x.testResults)) continue;
      reports.push(x);
      start.lastIndex = end;
    } catch {
      continue;
    }
  }
  return reports;
}

function readJest(output, add, toRelative) {
  const reports = jestReports(output), unloaded = [];
  for (const file of reports.flatMap((r) => r.testResults)) {
    const path = toRelative(String(file?.name ?? "")), tests = file?.assertionResults ?? [];
    if (file?.status === "failed" && !tests.length) unloaded.push(path);
    if (path && file.status) add(`${path} (whole file)`, file.status, { file: true });
    for (const t of tests) add([path, t.fullName ?? [...(t.ancestorTitles ?? []), t.title].join(" ")].filter(Boolean).join(NAME_SEPARATOR), t.status);
  }
  return { found: reports.length > 0, unloaded };
}

export function parseTestOutput(output, toRelative = (p) => p) {
  const { results, add } = counter();
  const jest = readJest(output, add, toRelative), tap = readTap(output, add);
  const format = [jest.found && "jest-json", tap && "tap"].filter(Boolean).join("+");
  return format ? { format, results, unloaded: jest.unloaded } : null;
}
