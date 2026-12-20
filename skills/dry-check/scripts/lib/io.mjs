import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export class UserError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

export const RUN_ID = `${Date.now().toString(36)}-${process.pid}`;

export const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

export const writeJson = (p, obj, indent) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(obj, null, indent) + "\n");
};

export const writeText = (p, text) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
};

export const readJsonl = (p) => {
  if (!existsSync(p)) return [];
  const rows = [];
  for (const line of readFileSync(p, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      // A run killed mid-write leaves a cut last line; the item it described is redone.
    }
  }
  return rows;
};

export const appendJsonl = (p, row) => {
  mkdirSync(dirname(p), { recursive: true });
  appendFileSync(p, JSON.stringify(row) + "\n");
};

export const loc = (file, start, end) => `${file}:${start}-${end}`;

export const splitLoc = (u) => {
  const i = u.lastIndexOf(":");
  const [s, e] = u.slice(i + 1).split("-");
  return [u.slice(0, i), Number(s), Number(e ?? s)];
};

export const pairKey = (a, b) => [a, b].sort().join("|");

export const splitLines = (text) => text.split(/\r?\n/);

export const countLines = (text) => splitLines(text).length - (text === "" || text.endsWith("\n") ? 1 : 0);

export function placeReader(root) {
  const files = new Map();
  return (u) => {
    const [f, s, e] = splitLoc(u);
    if (!files.has(f)) files.set(f, splitLines(readFileSync(join(root, f), "utf8")));
    return files.get(f).slice(s - 1, e).join("\n");
  };
}

export function lastJsonWhere(text, accept) {
  for (const raw of (text || "").split(/\r?\n/).reverse()) {
    const line = raw.trim().replace(/^`+|`+$/g, "");
    if (!line.startsWith("{")) continue;
    try {
      const x = JSON.parse(line);
      if (accept(x)) return x;
    } catch {
      continue;
    }
  }
  return null;
}

export const round = (x, digits = 4) => Math.round(x * 10 ** digits) / 10 ** digits;
