import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const PROTOCOL_VERSION = 1;

export interface ProjectInfo {
  name: string;
  basePath: string;
}

export interface InstanceRecord {
  protocolVersion: number;
  pid: number;
  port: number;
  token: string;
  ideName: string;
  ideVersion: string;
  startedAt: string;
  updatedAt?: string;
  paused?: boolean;
  projects: ProjectInfo[];
}

export interface HealthResponse {
  protocolVersion: number;
  pid: number;
  ideName: string;
  ideVersion: string;
  paused: boolean;
  projects: ProjectInfo[];
}

export interface CursorPosition {
  line: number;
  column: number;
}

export interface SelectionRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  text: string;
  truncated: boolean;
  totalLines: number;
  totalBytes: number;
}

export interface ActiveEditor {
  filePath: string;
  relativePath: string;
  languageId: string;
  isInProject: boolean;
  cursor: CursorPosition;
  selection: SelectionRange | null;
  updatedAt?: string;
}

export type NoEditorReason =
  | "paused"
  | "no_editor"
  | "external_file_blocked"
  | "project_not_found"
  | null;

export interface SelectionResponse {
  protocolVersion: number;
  paused: boolean;
  project: ProjectInfo | null;
  activeEditor: ActiveEditor | null;
  reason?: NoEditorReason;
}

export type WorkspaceBindingMode = "auto" | "manual" | "disconnected";

export interface WorkspaceBinding {
  mode: WorkspaceBindingMode;
  pid?: number;
  projectBasePath?: string;
  projectName?: string;
  updatedAt: string;
}

export interface ConversationSnapshot {
  lastTurnKey: string;
  lastStateHash: string;
  lastInitialNumSteps: number;
  hadActiveEditor: boolean;
  updatedAt: string;
}

export function getAgyIdeHome(): string {
  const override = process.env.AGY_IDE_HOME?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), ".agy-ide");
}

export function getInstancesDir(): string {
  return path.join(getAgyIdeHome(), "instances");
}

export function getBindingsDir(): string {
  return path.join(getAgyIdeHome(), "bindings");
}

export function getSessionsDir(): string {
  return path.join(getAgyIdeHome(), "sessions");
}

export function getWatchersDir(): string {
  return path.join(getAgyIdeHome(), "watchers");
}

export function normalizePath(inputPath: string): string {
  let resolved: string;
  try {
    resolved = fs.realpathSync(inputPath);
  } catch {
    resolved = path.resolve(inputPath);
  }
  // Normalize separators and trim trailing slash (except filesystem root)
  const parsed = path.parse(resolved);
  if (resolved.length > parsed.root.length && resolved.endsWith(path.sep)) {
    resolved = resolved.slice(0, -1);
  }
  if (process.platform === "win32" && /^[A-Z]:/.test(resolved)) {
    resolved = resolved[0]!.toLowerCase() + resolved.slice(1);
  }
  return resolved;
}

export function sha256Short(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 16);
}

export function ensurePrivateDir(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dirPath, 0o700);
  } catch {
    // Best-effort on non-POSIX filesystems
  }
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  ensurePrivateDir(dir);
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const payload = JSON.stringify(data, null, 2) + "\n";
  fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort on Windows
  }
  fs.renameSync(tmpPath, filePath);
}

export function readJsonSafe<T>(filePath: string): T | null {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function bindingFilePath(workspacePath: string): string {
  const normalized = normalizePath(workspacePath);
  return path.join(getBindingsDir(), `ws-${sha256Short(normalized)}.json`);
}

export function readWorkspaceBinding(workspacePath: string): WorkspaceBinding | null {
  return readJsonSafe<WorkspaceBinding>(bindingFilePath(workspacePath));
}

export function writeWorkspaceBinding(workspacePath: string, binding: WorkspaceBinding): void {
  writeJsonAtomic(bindingFilePath(workspacePath), binding);
}

export function clearWorkspaceBinding(workspacePath: string): void {
  try {
    fs.unlinkSync(bindingFilePath(workspacePath));
  } catch {
    // Ignore if missing
  }
}

function sessionFilePath(conversationId: string): string {
  return path.join(getSessionsDir(), `conv-${sha256Short(conversationId)}.json`);
}

export function readConversationSnapshot(conversationId: string): ConversationSnapshot | null {
  return readJsonSafe<ConversationSnapshot>(sessionFilePath(conversationId));
}

export function writeConversationSnapshot(
  conversationId: string,
  snapshot: ConversationSnapshot
): void {
  writeJsonAtomic(sessionFilePath(conversationId), snapshot);
}
