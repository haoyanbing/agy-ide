import path from "node:path";
import { discoverInstances, fetchSelection, matchProjectForWorkspace } from "./client.js";
import { readWorkspaceBinding } from "./protocol.js";

interface StatusLineInput {
  cwd?: string;
  workspace?: { current_dir?: string; project_dir?: string };
  workspacePaths?: string[];
}

// Fresh sky-azure blue (#38BDF8), single-width glyph to match native AGY status bar proportions
const SKY_BLUE = "\x1b[38;2;56;189;248m";
const DIM_SKY_BLUE = "\x1b[2;38;2;56;189;248m";
const RESET = "\x1b[0m";

function styleText(text: string, dimmed = false): string {
  if (process.env.NO_COLOR !== undefined) {
    return text;
  }
  return `${dimmed ? DIM_SKY_BLUE : SKY_BLUE}${text}${RESET}`;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  try {
    const raw = await readStdin();
    const input: StatusLineInput = raw.trim() ? (JSON.parse(raw) as StatusLineInput) : {};
    const workspacePath =
      input.workspace?.current_dir ||
      input.workspace?.project_dir ||
      input.workspacePaths?.[0] ||
      input.cwd ||
      process.cwd();

    const binding = readWorkspaceBinding(workspacePath);
    if (binding?.mode === "disconnected") {
      return;
    }

    const instances = await discoverInstances(300);
    const match = matchProjectForWorkspace(instances, workspacePath, binding);
    if (match.status !== "connected") {
      return;
    }

    const selection = await fetchSelection(match.instance, match.project.basePath, 300);
    if (!selection) {
      return;
    }

    if (selection.paused) {
      process.stdout.write(`${styleText(`○ idea ${match.project.name} (paused)`, true)}\n`);
      return;
    }

    const editor = selection.activeEditor;
    if (!editor) {
      process.stdout.write(`${styleText(`● idea ${match.project.name}`)}\n`);
      return;
    }

    const baseName = path.basename(editor.relativePath || editor.filePath);
    if (editor.selection) {
      const sel = editor.selection;
      const range = sel.startLine === sel.endLine ? `${sel.startLine}` : `${sel.startLine}-${sel.endLine}`;
      const lineCount = Math.max(1, sel.endLine - sel.startLine + 1);
      process.stdout.write(`${styleText(`● idea ${baseName}:${range} (${lineCount}L)`)}\n`);
    } else {
      process.stdout.write(`${styleText(`● idea ${baseName}:${editor.cursor.line}`)}\n`);
    }
  } catch {
    // Silent fail-open for statusLine
  }
}

void main();
