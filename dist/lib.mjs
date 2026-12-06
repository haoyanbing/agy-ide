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
function getSessionsDir() {
  return path.join(getAgyIdeHome(), "sessions");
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
function writeWorkspaceBinding(workspacePath, binding) {
  writeJsonAtomic(bindingFilePath(workspacePath), binding);
}
function clearWorkspaceBinding(workspacePath) {
  try {
    fs.unlinkSync(bindingFilePath(workspacePath));
  } catch {
  }
}
function sessionFilePath(conversationId) {
  return path.join(getSessionsDir(), `conv-${sha256Short(conversationId)}.json`);
}
function readConversationSnapshot(conversationId) {
  return readJsonSafe(sessionFilePath(conversationId));
}
function writeConversationSnapshot(conversationId, snapshot) {
  writeJsonAtomic(sessionFilePath(conversationId), snapshot);
}

// src/client.ts
import fs2 from "node:fs";
import path2 from "node:path";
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

// src/formatter.ts
import crypto2 from "node:crypto";
function computeFence(content) {
  const matches = content.match(/`+/g);
  const maxRun = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  return "`".repeat(Math.max(3, maxRun + 1));
}
function escapeXmlAttr(value) {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
function computeSelectionHash(response) {
  const editor = response.activeEditor;
  const canonical = {
    paused: response.paused,
    reason: response.reason ?? null,
    projectPath: response.project?.basePath ?? null,
    editor: editor ? {
      filePath: editor.filePath,
      relativePath: editor.relativePath,
      languageId: editor.languageId,
      cursor: editor.cursor,
      selection: editor.selection ? {
        startLine: editor.selection.startLine,
        startColumn: editor.selection.startColumn,
        endLine: editor.selection.endLine,
        endColumn: editor.selection.endColumn,
        text: editor.selection.text,
        truncated: editor.selection.truncated
      } : null
    } : null
  };
  return crypto2.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
function formatSystemContext(instance, response) {
  const ideName = escapeXmlAttr(instance.health.ideName || "IntelliJ IDEA");
  const projectName = escapeXmlAttr(response.project?.name || "");
  const editor = response.activeEditor;
  if (!editor) {
    const reasonText = response.reason === "paused" ? "IDE sync is paused." : response.reason === "external_file_blocked" ? "Active editor file is outside the project boundary." : "No active editor or selection.";
    return `<ide_context source="${ideName}" project="${projectName}">
${reasonText}
</ide_context>`;
  }
  const displayPath = editor.relativePath || editor.filePath;
  if (!editor.selection) {
    return [
      `<ide_context source="${ideName}" project="${projectName}">`,
      `Active file: ${displayPath}`,
      `Absolute path: ${editor.filePath}`,
      `Cursor position: line ${editor.cursor.line}, column ${editor.cursor.column}`,
      `No text is currently selected.`,
      `</ide_context>`
    ].join("\n");
  }
  const sel = editor.selection;
  const fence = computeFence(sel.text);
  const lang = editor.languageId || "";
  const rangeLabel = sel.startLine === sel.endLine ? `${sel.startLine}` : `${sel.startLine}-${sel.endLine}`;
  const truncSuffix = sel.truncated ? ` (truncated; total ${sel.totalLines} lines / ${sel.totalBytes} bytes)` : "";
  return [
    `<ide_context source="${ideName}" project="${projectName}">`,
    `Active file: ${displayPath}`,
    `Absolute path: ${editor.filePath}`,
    `Selected lines: ${rangeLabel}${truncSuffix}`,
    `${fence}${lang}`,
    sel.text,
    `${fence}`,
    `</ide_context>`
  ].join("\n");
}
function formatUserMarkdown(instance, response) {
  const editor = response.activeEditor;
  if (!editor) {
    return void 0;
  }
  const ideName = instance.health.ideName || "IDEA";
  const displayPath = editor.relativePath || editor.filePath;
  if (!editor.selection) {
    return `\u{1F4CE} **${ideName}** \`${displayPath}:${editor.cursor.line}\` (cursor)`;
  }
  const sel = editor.selection;
  const rangeLabel = sel.startLine === sel.endLine ? `${sel.startLine}` : `${sel.startLine}-${sel.endLine}`;
  const lineCount = Math.max(1, sel.endLine - sel.startLine + 1);
  const lineUnit = lineCount === 1 ? "line" : "lines";
  const truncTag = sel.truncated ? ", truncated" : "";
  return `\u{1F4CE} **${ideName}** \`${displayPath}:${rangeLabel}\` (${lineCount} ${lineUnit}${truncTag})`;
}

// src/hook.ts
import { pathToFileURL } from "node:url";
function buildTurnKey(input) {
  const steps = typeof input.initialNumSteps === "number" ? input.initialNumSteps : -1;
  const promptHash = sha256Short(input.lastUserInput ?? "");
  return `${steps}:${promptHash}`;
}
async function handlePreInvocation(input) {
  const workspacePath = input.workspacePaths?.[0] || input.cwd;
  if (!workspacePath) {
    return {};
  }
  const conversationId = input.conversationId?.trim();
  const snapshot = conversationId ? readConversationSnapshot(conversationId) : null;
  const turnKey = buildTurnKey(input);
  const currentSteps = typeof input.initialNumSteps === "number" ? input.initialNumSteps : 0;
  if (snapshot && snapshot.lastTurnKey === turnKey) {
    return {};
  }
  const binding = readWorkspaceBinding(workspacePath);
  if (binding?.mode === "disconnected") {
    return {};
  }
  const instances = await discoverInstances(800);
  if (instances.length === 0) {
    return {};
  }
  const match = matchProjectForWorkspace(instances, workspacePath, binding);
  if (match.status !== "connected") {
    return {};
  }
  const selectionResp = await fetchSelection(match.instance, match.project.basePath, 800);
  if (!selectionResp) {
    return {};
  }
  const stateHash = computeSelectionHash(selectionResp);
  const compacted = snapshot !== null && currentSteps < snapshot.lastInitialNumSteps;
  const hasActiveEditor = selectionResp.activeEditor !== null;
  if (!hasActiveEditor) {
    const previouslyHadEditor = snapshot?.hadActiveEditor === true;
    if (conversationId) {
      writeConversationSnapshot(conversationId, {
        lastTurnKey: turnKey,
        lastStateHash: stateHash,
        lastInitialNumSteps: currentSteps,
        hadActiveEditor: false,
        updatedAt: (/* @__PURE__ */ new Date()).toISOString()
      });
    }
    if (!previouslyHadEditor) {
      return {};
    }
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: formatSystemContext(match.instance, selectionResp)
          }
        }
      ]
    };
  }
  const changed = !snapshot || snapshot.lastStateHash !== stateHash || compacted;
  if (conversationId) {
    writeConversationSnapshot(conversationId, {
      lastTurnKey: turnKey,
      lastStateHash: stateHash,
      lastInitialNumSteps: currentSteps,
      hadActiveEditor: true,
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    });
  }
  if (!changed) {
    return {};
  }
  const systemMessageText = formatSystemContext(match.instance, selectionResp);
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: systemMessageText
        }
      }
    ]
  };
}
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}
async function main() {
  try {
    const raw = await readStdin();
    if (!raw.trim()) {
      process.stdout.write("{}\n");
      return;
    }
    const input = JSON.parse(raw);
    const output = await handlePreInvocation(input);
    process.stdout.write(JSON.stringify(output) + "\n");
  } catch {
    process.stdout.write("{}\n");
  }
}
var isDirectEntry = typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectEntry) {
  void main();
}
export {
  PROTOCOL_VERSION,
  clearWorkspaceBinding,
  computeSelectionHash,
  discoverInstances,
  ensurePrivateDir,
  fetchSelection,
  formatSystemContext,
  formatUserMarkdown,
  getAgyIdeHome,
  getBindingsDir,
  getInstancesDir,
  getSessionsDir,
  getWatchersDir,
  handlePreInvocation,
  isProcessAlive,
  matchProjectForWorkspace,
  normalizePath,
  readConversationSnapshot,
  readJsonSafe,
  readWorkspaceBinding,
  sha256Short,
  writeConversationSnapshot,
  writeJsonAtomic,
  writeWorkspaceBinding
};
