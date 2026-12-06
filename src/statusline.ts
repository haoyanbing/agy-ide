import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type AliveInstance,
  discoverInstances,
  fetchSelection,
  isProcessAlive,
  matchProjectForWorkspace,
} from "./client.js";
import {
  type ProjectInfo,
  type SelectionResponse,
  ensurePrivateDir,
  getInstancesDir,
  getWatchersDir,
  normalizePath,
  readJsonSafe,
  readWorkspaceBinding,
  writeJsonAtomic,
} from "./protocol.js";

interface StatusLineInput {
  cwd?: string;
  workspace?: { current_dir?: string; project_dir?: string };
  workspacePaths?: string[];
  session_id?: string;
  conversation_id?: string;
  agent_state?: string;
  product?: string;
}

interface StatusDisplay {
  plain: string;
  dimmed: boolean;
}

interface WatcherLock {
  agyPid: number;
  watcherPid: number;
  workspacePath: string;
  claimedAt: number;
}

interface CachedConnection {
  instance: AliveInstance;
  project: ProjectInfo;
  bindingKey: string;
  instancesSig: string;
}

// Fresh sky-azure blue (#38BDF8), single-width glyph to match native AGY status bar proportions
const SKY_BLUE = "\x1b[38;2;56;189;248m";
const DIM_SKY_BLUE = "\x1b[2;38;2;56;189;248m";
const RESET = "\x1b[0m";

const DEFAULT_WATCH_INTERVAL_MS = 500;
const MIN_WATCH_INTERVAL_MS = 300;
const MAX_WATCH_INTERVAL_MS = 5000;
const IDLE_BACKOFF_MS = 1500;
const CLAIM_TTL_MS = 3000;
const SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "fish", "ash", "ksh", "env"]);

function styleText(text: string, dimmed = false): string {
  if (process.env.NO_COLOR !== undefined) {
    return text;
  }
  return `${dimmed ? DIM_SKY_BLUE : SKY_BLUE}${text}${RESET}`;
}

function formatStatusDisplay(projectName: string, selection: SelectionResponse): StatusDisplay {
  if (selection.paused) {
    return { plain: `○ idea ${projectName} (paused)`, dimmed: true };
  }

  const editor = selection.activeEditor;
  if (!editor) {
    return { plain: `● idea ${projectName}`, dimmed: false };
  }

  const baseName = path.basename(editor.relativePath || editor.filePath);
  if (editor.selection) {
    const sel = editor.selection;
    const range = sel.startLine === sel.endLine ? `${sel.startLine}` : `${sel.startLine}-${sel.endLine}`;
    const lineCount = Math.max(1, sel.endLine - sel.startLine + 1);
    return { plain: `● idea ${baseName}:${range} (${lineCount}L)`, dimmed: false };
  }
  return { plain: `● idea ${baseName}:${editor.cursor.line}`, dimmed: false };
}

async function queryStatusDisplay(workspacePath: string): Promise<StatusDisplay | null> {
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

function parseWatchIntervalMs(): number {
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

function watcherLockPath(agyPid: number): string {
  return path.join(getWatchersDir(), `agy-${agyPid}.json`);
}

function isLockActive(lock: WatcherLock | null, normalizedWorkspace: string): boolean {
  if (!lock || lock.workspacePath !== normalizedWorkspace) {
    return false;
  }
  if (lock.watcherPid > 0 && isProcessAlive(lock.watcherPid)) {
    return true;
  }
  return lock.watcherPid === 0 && Date.now() - lock.claimedAt < CLAIM_TTL_MS;
}

function resolveHostPid(startPid: number): number | null {
  if (!Number.isInteger(startPid) || startPid <= 1) {
    return null;
  }
  let current = startPid;
  for (let depth = 0; depth < 3; depth++) {
    let out: string;
    try {
      out = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(current)], {
        encoding: "utf8",
        timeout: 200,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      // Fallback to direct parent when `ps` is unavailable (e.g., restricted environments)
      return current;
    }
    if (!out) {
      return current;
    }
    const match = out.match(/^(\d+)\s+(.+)$/);
    if (!match) {
      return current;
    }
    const parentPid = Number.parseInt(match[1]!, 10);
    const commBase = path.basename(match[2]!.trim()).replace(/^-/, "").toLowerCase();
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

function shouldWatch(input: StatusLineInput): number | null {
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

  // Only auto-start watcher when invoked with a real AGY CLI statusLine payload
  const hasAgyPayload = Boolean(
    input.session_id || input.agent_state || input.product || input.conversation_id
  );
  if (!hasAgyPayload) {
    return null;
  }

  return process.ppid > 1 ? process.ppid : null;
}

function ensureWatcher(input: StatusLineInput, workspacePath: string, initialPlain: string): void {
  const candidatePid = shouldWatch(input);
  if (!candidatePid) {
    return;
  }

  const normalizedWs = normalizePath(workspacePath);
  // Fast path: when `/bin/sh -c "node ..."` execs directly, candidatePid is already agyPid.
  const fastLock = readJsonSafe<WatcherLock>(watcherLockPath(candidatePid));
  if (isLockActive(fastLock, normalizedWs)) {
    return;
  }

  const agyPid = process.env.AGY_IDE_WATCH_PID ? candidatePid : resolveHostPid(candidatePid);
  if (!agyPid || !isProcessAlive(agyPid)) {
    return;
  }

  const lockPath = watcherLockPath(agyPid);
  const existing = agyPid === candidatePid ? fastLock : readJsonSafe<WatcherLock>(lockPath);
  if (isLockActive(existing, normalizedWs)) {
    return;
  }

  // If workspace changed for the same agy session, stop the old watcher before replacing it.
  if (existing && existing.watcherPid > 0 && isProcessAlive(existing.watcherPid)) {
    try {
      process.kill(existing.watcherPid, "SIGTERM");
    } catch {
      // Ignore race
    }
  }
  if (existing) {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Ignore race
    }
  }

  const claim: WatcherLock = {
    agyPid,
    watcherPid: 0,
    workspacePath: normalizedWs,
    claimedAt: Date.now(),
  };

  try {
    ensurePrivateDir(getWatchersDir());
    fs.writeFileSync(lockPath, JSON.stringify(claim, null, 2) + "\n", {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
  } catch {
    // Another concurrent statusline invocation won the race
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
        env: process.env,
      }
    );
    if (child.pid) {
      writeJsonAtomic(lockPath, {
        ...claim,
        watcherPid: child.pid,
      });
      child.unref();
    } else {
      fs.unlinkSync(lockPath);
    }
  } catch {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Ignore cleanup failure
    }
  }
}

function getInstancesDirSignature(): string {
  const dir = getInstancesDir();
  try {
    const stat = fs.statSync(dir);
    const names = fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
    return `${stat.mtimeMs}:${names.join(",")}`;
  } catch {
    return "missing";
  }
}

function cleanupStaleWatchers(ownAgyPid: number): void {
  const dir = getWatchersDir();
  let entries: string[];
  try {
    entries = fs.readdirSync(dir).filter((n) => n.startsWith("agy-") && n.endsWith(".json"));
  } catch {
    return;
  }
  for (const name of entries) {
    const fullPath = path.join(dir, name);
    const lock = readJsonSafe<WatcherLock>(fullPath);
    if (!lock) {
      continue;
    }
    if (lock.agyPid === ownAgyPid) {
      continue;
    }
    if (!isProcessAlive(lock.agyPid)) {
      try {
        fs.unlinkSync(fullPath);
      } catch {
        // Ignore race
      }
    }
  }
}

async function runWatcher(agyPid: number, workspacePath: string, initialPlain: string): Promise<void> {
  if (!Number.isInteger(agyPid) || agyPid <= 1 || !isProcessAlive(agyPid)) {
    return;
  }

  const lockPath = watcherLockPath(agyPid);
  const existing = readJsonSafe<WatcherLock>(lockPath);
  if (!existing || existing.watcherPid === 0) {
    writeJsonAtomic(lockPath, {
      agyPid,
      watcherPid: process.pid,
      workspacePath,
      claimedAt: Date.now(),
    });
  } else if (existing.watcherPid !== process.pid && isProcessAlive(existing.watcherPid)) {
    return;
  }

  cleanupStaleWatchers(agyPid);

  const cleanupOwnLock = () => {
    const current = readJsonSafe<WatcherLock>(lockPath);
    if (current && current.watcherPid === process.pid) {
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Ignore cleanup failure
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
  let cached: CachedConnection | null = null;
  let hasActiveConnection = initialPlain.length > 0;

  const pollOnce = async (): Promise<boolean> => {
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

    // Fast path: reuse matched instance & query /selection directly without /health
    if (
      cached &&
      cached.bindingKey === bindingKey &&
      cached.instancesSig === instancesSig &&
      isProcessAlive(cached.instance.record.pid)
    ) {
      const selection = await fetchSelection(cached.instance, cached.project.basePath, 300);
      if (selection && selection.reason !== "project_not_found") {
        hasActiveConnection = true;
        const display = formatStatusDisplay(cached.project.name, selection);
        return emitIfChanged(display.plain);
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
      instancesSig,
    };
    hasActiveConnection = true;
    const display = formatStatusDisplay(match.project.name, selection);
    return emitIfChanged(display.plain);
  };

  const emitIfChanged = (nextPlain: string): boolean => {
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
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
    if (stopped) {
      break;
    }

    if (!isProcessAlive(agyPid)) {
      break;
    }

    const lock = readJsonSafe<WatcherLock>(lockPath);
    if (lock && lock.watcherPid > 0 && lock.watcherPid !== process.pid) {
      break;
    }

    try {
      const ok = await pollOnce();
      if (!ok) {
        break;
      }
    } catch {
      // Never crash watcher loop on transient local I/O errors
    }
  }

  cleanupOwnLock();
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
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
    const input: StatusLineInput = raw.trim() ? (JSON.parse(raw) as StatusLineInput) : {};
    const workspacePath =
      input.workspace?.current_dir ||
      input.workspace?.project_dir ||
      input.workspacePaths?.[0] ||
      input.cwd ||
      process.cwd();

    const display = await queryStatusDisplay(workspacePath);
    if (display) {
      process.stdout.write(`${styleText(display.plain, display.dimmed)}\n`);
    }

    ensureWatcher(input, workspacePath, display?.plain ?? "");
  } catch {
    // Silent fail-open for statusLine
  }
}

void main();
