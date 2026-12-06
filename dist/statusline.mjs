// src/statusline.ts
import { execFileSync, spawn } from "node:child_process";
import fs3 from "node:fs";
import path3 from "node:path";
import { fileURLToPath } from "node:url";

// src/client.ts
import fs2 from "node:fs";
import path2 from "node:path";

// src/protocol.ts
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
var PROTOCOL_VERSION = 1;
function getAgyIdeHome() {
  const override = process.env.AGY_IDE_HOME?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), ".agy-ide");
}
function getInstancesDir() {
  return path.join(getAgyIdeHome(), "instances");
}
function getBindingsDir() {
  return path.join(getAgyIdeHome(), "bindings");
}
function getWatchersDir() {
  return path.join(getAgyIdeHome(), "watchers");
}
function normalizePath(inputPath) {
  let resolved;
  try {
    resolved = fs.realpathSync(inputPath);
  } catch {
    resolved = path.resolve(inputPath);
  }
  const parsed = path.parse(resolved);
  if (resolved.length > parsed.root.length && resolved.endsWith(path.sep)) {
    resolved = resolved.slice(0, -1);
  }
  if (process.platform === "win32" && /^[A-Z]:/.test(resolved)) {
    resolved = resolved[0].toLowerCase() + resolved.slice(1);
  }
  return resolved;
}
function sha256Short(value) {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 16);
}
function ensurePrivateDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true, mode: 448 });
  try {
    fs.chmodSync(dirPath, 448);
  } catch {
  }
}
function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const payload = JSON.stringify(data, null, 2) + "\n";
  fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 384 });
  try {
    fs.chmodSync(tmpPath, 384);
  } catch {
  }
  fs.renameSync(tmpPath, filePath);
}
function readJsonSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
function bindingFilePath(workspacePath) {
  const normalized = normalizePath(workspacePath);
  return path.join(getBindingsDir(), `ws-${sha256Short(normalized)}.json`);
}
function readWorkspaceBinding(workspacePath) {
  return readJsonSafe(bindingFilePath(workspacePath));
}

// src/client.ts
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err?.code;
    return code === "EPERM";
  }
}
async function fetchJsonWithTimeout(url, token, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        "X-Auth-Token": token,
        Accept: "application/json"
      },
      signal: controller.signal
    });
    if (!res.ok) {
      return null;
    }
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
async function discoverInstances(timeoutMs = 800) {
  const dir = getInstancesDir();
  let entries;
  try {
    entries = fs2.readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }
  const probes = entries.map(async (filename) => {
    const fullPath = path2.join(dir, filename);
    const record = readJsonSafe(fullPath);
    if (!record || record.protocolVersion !== PROTOCOL_VERSION || typeof record.port !== "number" || record.port <= 0 || typeof record.token !== "string" || record.token.length === 0) {
      return null;
    }
    if (!isProcessAlive(record.pid)) {
      try {
        fs2.unlinkSync(fullPath);
      } catch {
      }
      return null;
    }
    const health = await fetchJsonWithTimeout(
      `http://127.0.0.1:${record.port}/health`,
      record.token,
      timeoutMs
    );
    if (!health || health.protocolVersion !== PROTOCOL_VERSION) {
      return null;
    }
    const projects = Array.isArray(health.projects) ? health.projects : record.projects ?? [];
    return {
      record: {
        ...record,
        paused: health.paused,
        projects
      },
      health,
      projects
    };
  });
  const results = await Promise.all(probes);
  return results.filter((item) => item !== null);
}
function isSameOrChildPath(parentPath, childPath) {
  if (parentPath === childPath) {
    return true;
  }
  const rel = path2.relative(parentPath, childPath);
  return rel !== "" && !rel.startsWith("..") && !path2.isAbsolute(rel);
}
function matchProjectForWorkspace(instances, workspacePath, binding) {
  if (binding?.mode === "disconnected") {
    return { status: "disconnected" };
  }
  if (binding?.mode === "manual" && binding.projectBasePath) {
    const targetNorm = normalizePath(binding.projectBasePath);
    if (binding.pid) {
      for (const instance of instances) {
        if (instance.record.pid !== binding.pid) continue;
        const proj = instance.projects.find((p) => normalizePath(p.basePath) === targetNorm);
        if (proj) {
          return { status: "connected", mode: "manual", instance, project: proj };
        }
      }
    }
    for (const instance of instances) {
      const proj = instance.projects.find((p) => normalizePath(p.basePath) === targetNorm);
      if (proj) {
        return { status: "connected", mode: "manual", instance, project: proj };
      }
    }
    return { status: "binding_stale", binding };
  }
  const wsNorm = normalizePath(workspacePath);
  const exactMatches = [];
  const prefixMatches = [];
  for (const instance of instances) {
    for (const project of instance.projects) {
      if (!project.basePath) continue;
      const projNorm = normalizePath(project.basePath);
      if (projNorm === wsNorm) {
        exactMatches.push({ instance, project });
      } else if (isSameOrChildPath(projNorm, wsNorm)) {
        prefixMatches.push({ instance, project, score: projNorm.length });
      } else if (isSameOrChildPath(wsNorm, projNorm)) {
        prefixMatches.push({ instance, project, score: wsNorm.length });
      }
    }
  }
  if (exactMatches.length === 1) {
    const winner = exactMatches[0];
    return { status: "connected", mode: "auto", instance: winner.instance, project: winner.project };
  }
  if (exactMatches.length > 1) {
    return { status: "ambiguous", candidates: exactMatches };
  }
  if (prefixMatches.length > 0) {
    const maxScore = Math.max(...prefixMatches.map((m) => m.score));
    const best = prefixMatches.filter((m) => m.score === maxScore);
    if (best.length === 1) {
      const winner = best[0];
      return {
        status: "connected",
        mode: "auto",
        instance: winner.instance,
        project: winner.project
      };
    }
    return {
      status: "ambiguous",
      candidates: best.map(({ instance, project }) => ({ instance, project }))
    };
  }
  return { status: "unmatched" };
}
async function fetchSelection(instance, projectBasePath, timeoutMs = 800) {
  const query = projectBasePath ? `?project=${encodeURIComponent(projectBasePath)}` : "";
  return fetchJsonWithTimeout(
    `http://127.0.0.1:${instance.record.port}/selection${query}`,
    instance.record.token,
    timeoutMs
  );
}

// src/statusline.ts
var SKY_BLUE = "\x1B[38;2;56;189;248m";
var DIM_SKY_BLUE = "\x1B[2;38;2;56;189;248m";
var RESET = "\x1B[0m";
var DEFAULT_WATCH_INTERVAL_MS = 500;
var MIN_WATCH_INTERVAL_MS = 300;
var MAX_WATCH_INTERVAL_MS = 5e3;
var IDLE_BACKOFF_MS = 1500;
var CLAIM_TTL_MS = 3e3;
var SHELL_NAMES = /* @__PURE__ */ new Set(["sh", "bash", "zsh", "dash", "fish", "ash", "ksh", "env"]);
function styleText(text, dimmed = false) {
  if (process.env.NO_COLOR !== void 0) {
    return text;
  }
  return `${dimmed ? DIM_SKY_BLUE : SKY_BLUE}${text}${RESET}`;
}
function formatStatusDisplay(projectName, selection) {
  if (selection.paused) {
    return { plain: `\u25CB idea ${projectName} (paused)`, dimmed: true };
  }
  const editor = selection.activeEditor;
  if (!editor) {
    return { plain: `\u25CF idea ${projectName}`, dimmed: false };
  }
  const baseName = path3.basename(editor.relativePath || editor.filePath);
  if (editor.selection) {
    const sel = editor.selection;
    const range = sel.startLine === sel.endLine ? `${sel.startLine}` : `${sel.startLine}-${sel.endLine}`;
    const lineCount = Math.max(1, sel.endLine - sel.startLine + 1);
    return { plain: `\u25CF idea ${baseName}:${range} (${lineCount}L)`, dimmed: false };
  }
  return { plain: `\u25CF idea ${baseName}:${editor.cursor.line}`, dimmed: false };
}
async function queryStatusDisplay(workspacePath) {
  const binding = readWorkspaceBinding(workspacePath);
  if (binding?.mode === "disconnected") {
    return null;
  }
  const instances = await discoverInstances(300);
  const match = matchProjectForWorkspace(instances, workspacePath, binding);
  if (match.status !== "connected") {
    return null;
  }
  const selection = await fetchSelection(match.instance, match.project.basePath, 300);
  if (!selection) {
    return null;
  }
  return formatStatusDisplay(match.project.name, selection);
}
function parseWatchIntervalMs() {
  const raw = process.env.AGY_IDE_WATCH_INTERVAL_MS?.trim();
  if (!raw) {
    return DEFAULT_WATCH_INTERVAL_MS;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_WATCH_INTERVAL_MS;
  }
  return Math.min(MAX_WATCH_INTERVAL_MS, Math.max(MIN_WATCH_INTERVAL_MS, parsed));
}
function watcherLockPath(agyPid) {
  return path3.join(getWatchersDir(), `agy-${agyPid}.json`);
}
function isLockActive(lock, normalizedWorkspace) {
  if (!lock || lock.workspacePath !== normalizedWorkspace) {
    return false;
  }
  if (lock.watcherPid > 0 && isProcessAlive(lock.watcherPid)) {
    return true;
  }
  return lock.watcherPid === 0 && Date.now() - lock.claimedAt < CLAIM_TTL_MS;
}
function resolveHostPid(startPid) {
  if (!Number.isInteger(startPid) || startPid <= 1) {
    return null;
  }
  let current = startPid;
  for (let depth = 0; depth < 3; depth++) {
    let out;
    try {
      out = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(current)], {
        encoding: "utf8",
        timeout: 200,
        stdio: ["ignore", "pipe", "ignore"]
      }).trim();
    } catch {
      return current;
    }
    if (!out) {
      return current;
    }
    const match = out.match(/^(\d+)\s+(.+)$/);
    if (!match) {
      return current;
    }
    const parentPid = Number.parseInt(match[1], 10);
    const commBase = path3.basename(match[2].trim()).replace(/^-/, "").toLowerCase();
    if (!SHELL_NAMES.has(commBase)) {
      return current;
    }
    if (!Number.isInteger(parentPid) || parentPid <= 1) {
      return null;
    }
    current = parentPid;
  }
  return current > 1 ? current : null;
}
function shouldWatch(input) {
  if (process.platform === "win32") {
    return null;
  }
  const opt = process.env.AGY_IDE_STATUSLINE_WATCH?.trim().toLowerCase();
  if (opt === "0" || opt === "false" || opt === "off") {
    return null;
  }
  const overridePid = process.env.AGY_IDE_WATCH_PID?.trim();
  if (overridePid) {
    const parsed = Number.parseInt(overridePid, 10);
    return Number.isInteger(parsed) && parsed > 1 ? parsed : null;
  }
  const hasAgyPayload = Boolean(
    input.session_id || input.agent_state || input.product || input.conversation_id
  );
  if (!hasAgyPayload) {
    return null;
  }
  return process.ppid > 1 ? process.ppid : null;
}
function ensureWatcher(input, workspacePath, initialPlain) {
  const candidatePid = shouldWatch(input);
  if (!candidatePid) {
    return;
  }
  const normalizedWs = normalizePath(workspacePath);
  const fastLock = readJsonSafe(watcherLockPath(candidatePid));
  if (isLockActive(fastLock, normalizedWs)) {
    return;
  }
  const agyPid = process.env.AGY_IDE_WATCH_PID ? candidatePid : resolveHostPid(candidatePid);
  if (!agyPid || !isProcessAlive(agyPid)) {
    return;
  }
  const lockPath = watcherLockPath(agyPid);
  const existing = agyPid === candidatePid ? fastLock : readJsonSafe(lockPath);
  if (isLockActive(existing, normalizedWs)) {
    return;
  }
  if (existing && existing.watcherPid > 0 && isProcessAlive(existing.watcherPid)) {
    try {
      process.kill(existing.watcherPid, "SIGTERM");
    } catch {
    }
  }
  if (existing) {
    try {
      fs3.unlinkSync(lockPath);
    } catch {
    }
  }
  const claim = {
    agyPid,
    watcherPid: 0,
    workspacePath: normalizedWs,
    claimedAt: Date.now()
  };
  try {
    ensurePrivateDir(getWatchersDir());
    fs3.writeFileSync(lockPath, JSON.stringify(claim, null, 2) + "\n", {
      encoding: "utf8",
      flag: "wx",
      mode: 384
    });
  } catch {
    return;
  }
  try {
    const scriptPath = fileURLToPath(import.meta.url);
    const child = spawn(
      process.execPath,
      [scriptPath, "--watch", String(agyPid), normalizedWs, initialPlain],
      {
        detached: true,
        stdio: "ignore",
        env: process.env
      }
    );
    if (child.pid) {
      writeJsonAtomic(lockPath, {
        ...claim,
        watcherPid: child.pid
      });
      child.unref();
    } else {
      fs3.unlinkSync(lockPath);
    }
  } catch {
    try {
      fs3.unlinkSync(lockPath);
    } catch {
    }
  }
}
function getInstancesDirSignature() {
  const dir = getInstancesDir();
  try {
    const stat = fs3.statSync(dir);
    const names = fs3.readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
    return `${stat.mtimeMs}:${names.join(",")}`;
  } catch {
    return "missing";
  }
}
function cleanupStaleWatchers(ownAgyPid) {
  const dir = getWatchersDir();
  let entries;
  try {
    entries = fs3.readdirSync(dir).filter((n) => n.startsWith("agy-") && n.endsWith(".json"));
  } catch {
    return;
  }
  for (const name of entries) {
    const fullPath = path3.join(dir, name);
    const lock = readJsonSafe(fullPath);
    if (!lock) {
      continue;
    }
    if (lock.agyPid === ownAgyPid) {
      continue;
    }
    if (!isProcessAlive(lock.agyPid)) {
      try {
        fs3.unlinkSync(fullPath);
      } catch {
      }
    }
  }
}
async function runWatcher(agyPid, workspacePath, initialPlain) {
  if (!Number.isInteger(agyPid) || agyPid <= 1 || !isProcessAlive(agyPid)) {
    return;
  }
  const lockPath = watcherLockPath(agyPid);
  const existing = readJsonSafe(lockPath);
  if (!existing || existing.watcherPid === 0) {
    writeJsonAtomic(lockPath, {
      agyPid,
      watcherPid: process.pid,
      workspacePath,
      claimedAt: Date.now()
    });
  } else if (existing.watcherPid !== process.pid && isProcessAlive(existing.watcherPid)) {
    return;
  }
  cleanupStaleWatchers(agyPid);
  const cleanupOwnLock = () => {
    const current = readJsonSafe(lockPath);
    if (current && current.watcherPid === process.pid) {
      try {
        fs3.unlinkSync(lockPath);
      } catch {
      }
    }
  };
  let stopped = false;
  const stop = () => {
    stopped = true;
    cleanupOwnLock();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const intervalMs = parseWatchIntervalMs();
  let lastPlain = initialPlain;
  let cached = null;
  let hasActiveConnection = initialPlain.length > 0;
  const pollOnce = async () => {
    const binding = readWorkspaceBinding(workspacePath);
    if (binding?.mode === "disconnected") {
      cached = null;
      hasActiveConnection = false;
      return emitIfChanged("");
    }
    const bindingKey = binding ? JSON.stringify(binding) : "";
    const instancesSig = getInstancesDirSignature();
    if (instancesSig === "missing" || instancesSig.endsWith(":")) {
      cached = null;
      hasActiveConnection = false;
      return emitIfChanged("");
    }
    if (cached && cached.bindingKey === bindingKey && cached.instancesSig === instancesSig && isProcessAlive(cached.instance.record.pid)) {
      const selection2 = await fetchSelection(cached.instance, cached.project.basePath, 300);
      if (selection2 && selection2.reason !== "project_not_found") {
        hasActiveConnection = true;
        const display2 = formatStatusDisplay(cached.project.name, selection2);
        return emitIfChanged(display2.plain);
      }
      cached = null;
    }
    const instances = await discoverInstances(300);
    const match = matchProjectForWorkspace(instances, workspacePath, binding);
    if (match.status !== "connected") {
      cached = null;
      hasActiveConnection = false;
      return emitIfChanged("");
    }
    const selection = await fetchSelection(match.instance, match.project.basePath, 300);
    if (!selection || selection.reason === "project_not_found") {
      cached = null;
      hasActiveConnection = false;
      return emitIfChanged("");
    }
    cached = {
      instance: match.instance,
      project: match.project,
      bindingKey,
      instancesSig
    };
    hasActiveConnection = true;
    const display = formatStatusDisplay(match.project.name, selection);
    return emitIfChanged(display.plain);
  };
  const emitIfChanged = (nextPlain) => {
    if (nextPlain !== lastPlain) {
      lastPlain = nextPlain;
      try {
        process.kill(agyPid, "SIGWINCH");
      } catch {
        return false;
      }
    }
    return true;
  };
  while (!stopped) {
    const delay = hasActiveConnection ? intervalMs : Math.max(intervalMs, IDLE_BACKOFF_MS);
    await new Promise((resolve) => setTimeout(resolve, delay));
    if (stopped) {
      break;
    }
    if (!isProcessAlive(agyPid)) {
      break;
    }
    const lock = readJsonSafe(lockPath);
    if (lock && lock.watcherPid > 0 && lock.watcherPid !== process.pid) {
      break;
    }
    try {
      const ok = await pollOnce();
      if (!ok) {
        break;
      }
    } catch {
    }
  }
  cleanupOwnLock();
}
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}
async function main() {
  if (process.argv[2] === "--watch") {
    const agyPid = Number.parseInt(process.argv[3] ?? "", 10);
    const workspacePath = process.argv[4] ?? "";
    const initialPlain = process.argv[5] ?? "";
    if (workspacePath) {
      await runWatcher(agyPid, workspacePath, initialPlain);
    }
    return;
  }
  try {
    const raw = await readStdin();
    const input = raw.trim() ? JSON.parse(raw) : {};
    const workspacePath = input.workspace?.current_dir || input.workspace?.project_dir || input.workspacePaths?.[0] || input.cwd || process.cwd();
    const display = await queryStatusDisplay(workspacePath);
    if (display) {
      process.stdout.write(`${styleText(display.plain, display.dimmed)}
`);
    }
    ensureWatcher(input, workspacePath, display?.plain ?? "");
  } catch {
  }
}
void main();
