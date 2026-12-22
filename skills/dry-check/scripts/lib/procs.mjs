import { spawn, spawnSync } from "node:child_process";

const KILL_GRACE_MS = 5000;
const children = new Set();

function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

export function killAllChildren() {
  for (const c of children) killTree(c);
}

export function runProcess(file, args, { cwd, env, input = "", timeoutMs, shell = false }) {
  return new Promise((resolve) => {
    let settled = false, timedOut = false, grace = null;
    const out = [], err = [];
    const child = spawn(file, args, { cwd, env, shell, windowsHide: true, detached: process.platform !== "win32" });
    children.add(child);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      // A process the command left behind can hold the pipes after the command is gone, and then "close" never comes; KILL_GRACE_MS bounds the wait.
      grace = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(child.exitCode, child.signalCode);
      }, KILL_GRACE_MS);
    }, timeoutMs);
    const finish = (code, signal, spawnError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      children.delete(child);
      resolve({ code, signal, timedOut, spawnError: spawnError ?? null, stdout: Buffer.concat(out).toString("utf8"), stderr: `${Buffer.concat(err).toString("utf8")}${spawnError ? String(spawnError) : ""}` });
    };
    child.stdout.on("data", (b) => out.push(b));
    child.stderr.on("data", (b) => err.push(b));
    child.on("error", (e) => finish(null, null, e));
    child.on("close", (code, signal) => finish(code, signal));
    child.stdin.on("error", () => {});
    child.stdin.end(input, "utf8");
  });
}
