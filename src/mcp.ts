import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  type AliveInstance,
  discoverInstances,
  fetchSelection,
  matchProjectForWorkspace,
} from "./client.js";
import {
  type ProjectInfo,
  clearWorkspaceBinding,
  normalizePath,
  readWorkspaceBinding,
  writeWorkspaceBinding,
} from "./protocol.js";

function jsonResult(data: unknown, isError = false) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function resolveProjectTarget(
  instances: AliveInstance[],
  target: string,
  pid?: number
): { instance: AliveInstance; project: ProjectInfo } | null {
  const trimmed = target.trim();
  const normalizedTarget = normalizePath(trimmed);
  const lowerTarget = trimmed.toLowerCase();

  const pool = pid ? instances.filter((i) => i.record.pid === pid) : instances;

  // 1. Exact path match
  for (const instance of pool) {
    for (const project of instance.projects) {
      if (normalizePath(project.basePath) === normalizedTarget) {
        return { instance, project };
      }
    }
  }
  // 2. Exact project name match (case-insensitive)
  for (const instance of pool) {
    for (const project of instance.projects) {
      if (project.name.toLowerCase() === lowerTarget) {
        return { instance, project };
      }
    }
  }
  // 3. Substring match on project name or basePath
  const partials: Array<{ instance: AliveInstance; project: ProjectInfo }> = [];
  for (const instance of pool) {
    for (const project of instance.projects) {
      if (
        project.name.toLowerCase().includes(lowerTarget) ||
        project.basePath.toLowerCase().includes(lowerTarget)
      ) {
        partials.push({ instance, project });
      }
    }
  }
  if (partials.length === 1) {
    return partials[0]!;
  }
  return null;
}

const server = new McpServer({
  name: "agy-ide-bridge",
  version: "0.0.2",
});

server.tool(
  "ide_list",
  "List all running JetBrains IDE instances and their open projects discovered by AGY IDE.",
  {},
  async () => {
    const instances = await discoverInstances(1000);
    return jsonResult({
      count: instances.length,
      instances: instances.map((i) => ({
        pid: i.record.pid,
        ideName: i.health.ideName,
        ideVersion: i.health.ideVersion,
        paused: i.health.paused,
        projects: i.projects,
      })),
    });
  }
);

server.tool(
  "ide_status",
  "Show the AGY IDE connection status and current active editor summary for a workspace.",
  {
    workspacePath: z.string().min(1).describe("Absolute path of the current AGY workspace"),
  },
  async ({ workspacePath }) => {
    const binding = readWorkspaceBinding(workspacePath);
    const instances = await discoverInstances(1000);
    const match = matchProjectForWorkspace(instances, workspacePath, binding);

    if (match.status === "connected") {
      const selection = await fetchSelection(match.instance, match.project.basePath, 1000);
      return jsonResult({
        status: "connected",
        mode: match.mode,
        workspacePath: normalizePath(workspacePath),
        ide: {
          pid: match.instance.record.pid,
          ideName: match.instance.health.ideName,
          ideVersion: match.instance.health.ideVersion,
          paused: match.instance.health.paused,
        },
        project: match.project,
        activeEditor: selection?.activeEditor
          ? {
              filePath: selection.activeEditor.filePath,
              relativePath: selection.activeEditor.relativePath,
              cursor: selection.activeEditor.cursor,
              hasSelection: selection.activeEditor.selection !== null,
              selectionRange: selection.activeEditor.selection
                ? {
                    startLine: selection.activeEditor.selection.startLine,
                    endLine: selection.activeEditor.selection.endLine,
                    truncated: selection.activeEditor.selection.truncated,
                  }
                : null,
            }
          : null,
        reason: selection?.reason ?? null,
      });
    }

    return jsonResult({
      status: match.status,
      workspacePath: normalizePath(workspacePath),
      binding,
      availableInstances: instances.map((i) => ({
        pid: i.record.pid,
        ideName: i.health.ideName,
        ideVersion: i.health.ideVersion,
        projects: i.projects,
      })),
    });
  }
);

server.tool(
  "ide_connect",
  "Bind a workspace to a specific open IntelliJ project, or restore automatic workspace matching.",
  {
    workspacePath: z.string().min(1).describe("Absolute path of the current AGY workspace"),
    target: z
      .string()
      .optional()
      .describe("Project name or absolute base path to bind (required unless mode is 'auto')"),
    pid: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Optional IDE process PID when multiple IDE instances open the same project"),
    mode: z
      .enum(["manual", "auto"])
      .optional()
      .describe("Set to 'auto' to clear manual binding and restore automatic path matching"),
  },
  async ({ workspacePath, target, pid, mode }) => {
    if (mode === "auto") {
      clearWorkspaceBinding(workspacePath);
      const instances = await discoverInstances(1000);
      const match = matchProjectForWorkspace(instances, workspacePath, null);
      return jsonResult({
        action: "auto_restored",
        status: match.status,
        project: match.status === "connected" ? match.project : null,
      });
    }

    if (!target || !target.trim()) {
      return jsonResult(
        { error: "Provide 'target' (project name or path) or set mode='auto'." },
        true
      );
    }

    const instances = await discoverInstances(1000);
    const resolved = resolveProjectTarget(instances, target, pid);
    if (!resolved) {
      return jsonResult(
        {
          error: `No unique open IDE project matched '${target}'.`,
          availableProjects: instances.flatMap((i) =>
            i.projects.map((p) => ({
              pid: i.record.pid,
              ideName: i.health.ideName,
              name: p.name,
              basePath: p.basePath,
            }))
          ),
        },
        true
      );
    }

    writeWorkspaceBinding(workspacePath, {
      mode: "manual",
      pid: resolved.instance.record.pid,
      projectBasePath: resolved.project.basePath,
      projectName: resolved.project.name,
      updatedAt: new Date().toISOString(),
    });

    return jsonResult({
      action: "connected",
      mode: "manual",
      ide: {
        pid: resolved.instance.record.pid,
        ideName: resolved.instance.health.ideName,
        ideVersion: resolved.instance.health.ideVersion,
      },
      project: resolved.project,
    });
  }
);

server.tool(
  "ide_disconnect",
  "Disconnect automatic IDE selection synchronization for a workspace.",
  {
    workspacePath: z.string().min(1).describe("Absolute path of the current AGY workspace"),
  },
  async ({ workspacePath }) => {
    writeWorkspaceBinding(workspacePath, {
      mode: "disconnected",
      updatedAt: new Date().toISOString(),
    });
    return jsonResult({
      action: "disconnected",
      workspacePath: normalizePath(workspacePath),
    });
  }
);

server.tool(
  "ide_get_selection",
  "Fetch the live active editor file, cursor position, and selected code from the connected IntelliJ IDE.",
  {
    workspacePath: z.string().min(1).describe("Absolute path of the current AGY workspace"),
  },
  async ({ workspacePath }) => {
    const binding = readWorkspaceBinding(workspacePath);
    const instances = await discoverInstances(1000);
    const match = matchProjectForWorkspace(instances, workspacePath, binding);

    if (match.status !== "connected") {
      return jsonResult(
        {
          status: match.status,
          error: "Workspace is not currently connected to an IDE project.",
        },
        true
      );
    }

    const selection = await fetchSelection(match.instance, match.project.basePath, 1000);
    if (!selection) {
      return jsonResult({ error: "Failed to fetch live selection from IDE bridge." }, true);
    }

    return jsonResult({
      ide: {
        pid: match.instance.record.pid,
        ideName: match.instance.health.ideName,
        ideVersion: match.instance.health.ideVersion,
      },
      ...selection,
    });
  }
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  process.stderr.write(`agy-ide-bridge fatal error: ${String(err)}\n`);
  process.exit(1);
});
