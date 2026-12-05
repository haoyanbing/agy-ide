import crypto from "node:crypto";
import type { AliveInstance } from "./client.js";
import type { SelectionResponse } from "./protocol.js";

function computeFence(content: string): string {
  const matches = content.match(/`+/g);
  const maxRun = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  return "`".repeat(Math.max(3, maxRun + 1));
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function computeSelectionHash(response: SelectionResponse): string {
  const editor = response.activeEditor;
  const canonical = {
    paused: response.paused,
    reason: response.reason ?? null,
    projectPath: response.project?.basePath ?? null,
    editor: editor
      ? {
          filePath: editor.filePath,
          relativePath: editor.relativePath,
          languageId: editor.languageId,
          cursor: editor.cursor,
          selection: editor.selection
            ? {
                startLine: editor.selection.startLine,
                startColumn: editor.selection.startColumn,
                endLine: editor.selection.endLine,
                endColumn: editor.selection.endColumn,
                text: editor.selection.text,
                truncated: editor.selection.truncated,
              }
            : null,
        }
      : null,
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function formatSystemContext(instance: AliveInstance, response: SelectionResponse): string {
  const ideName = escapeXmlAttr(instance.health.ideName || "IntelliJ IDEA");
  const projectName = escapeXmlAttr(response.project?.name || "");
  const editor = response.activeEditor;

  if (!editor) {
    const reasonText =
      response.reason === "paused"
        ? "IDE sync is paused."
        : response.reason === "external_file_blocked"
          ? "Active editor file is outside the project boundary."
          : "No active editor or selection.";
    return `<ide_context source="${ideName}" project="${projectName}">\n${reasonText}\n</ide_context>`;
  }

  const displayPath = editor.relativePath || editor.filePath;
  if (!editor.selection) {
    return [
      `<ide_context source="${ideName}" project="${projectName}">`,
      `Active file: ${displayPath}`,
      `Absolute path: ${editor.filePath}`,
      `Cursor position: line ${editor.cursor.line}, column ${editor.cursor.column}`,
      `No text is currently selected.`,
      `</ide_context>`,
    ].join("\n");
  }

  const sel = editor.selection;
  const fence = computeFence(sel.text);
  const lang = editor.languageId || "";
  const rangeLabel =
    sel.startLine === sel.endLine ? `${sel.startLine}` : `${sel.startLine}-${sel.endLine}`;
  const truncSuffix = sel.truncated
    ? ` (truncated; total ${sel.totalLines} lines / ${sel.totalBytes} bytes)`
    : "";

  return [
    `<ide_context source="${ideName}" project="${projectName}">`,
    `Active file: ${displayPath}`,
    `Absolute path: ${editor.filePath}`,
    `Selected lines: ${rangeLabel}${truncSuffix}`,
    `${fence}${lang}`,
    sel.text,
    `${fence}`,
    `</ide_context>`,
  ].join("\n");
}

export function formatUserMarkdown(
  instance: AliveInstance,
  response: SelectionResponse
): string | undefined {
  const editor = response.activeEditor;
  if (!editor) {
    return undefined;
  }

  const ideName = instance.health.ideName || "IDEA";
  const displayPath = editor.relativePath || editor.filePath;
  if (!editor.selection) {
    return `📎 **${ideName}** \`${displayPath}:${editor.cursor.line}\` (cursor)`;
  }

  const sel = editor.selection;
  const rangeLabel =
    sel.startLine === sel.endLine ? `${sel.startLine}` : `${sel.startLine}-${sel.endLine}`;
  const lineCount = Math.max(1, sel.endLine - sel.startLine + 1);
  const lineUnit = lineCount === 1 ? "line" : "lines";
  const truncTag = sel.truncated ? ", truncated" : "";
  return `📎 **${ideName}** \`${displayPath}:${rangeLabel}\` (${lineCount} ${lineUnit}${truncTag})`;
}
