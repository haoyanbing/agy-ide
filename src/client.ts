import fs from "node:fs";
import path from "node:path";
import {
  type HealthResponse,
  type InstanceRecord,
  type ProjectInfo,
  type SelectionResponse,
  type WorkspaceBinding,
  PROTOCOL_VERSION,
  getInstancesDir,
  normalizePath,
  readJsonSafe,
} from "./protocol.js";

export interface AliveInstance {
  record: InstanceRecord;
  health: HealthResponse;
  projects: ProjectInfo[];
}

export interface ProjectCandidate {
  instance: AliveInstance;
  project: ProjectInfo;
}

export type MatchResult =
  | { status: "disconnected" }
  | { status: "connected"; mode: "auto" | "manual"; instance: AliveInstance; project: ProjectInfo }
  | { status: "binding_stale"; binding: WorkspaceBinding }
  | { status: "ambiguous"; candidates: ProjectCandidate[] }
  | { status: "unmatched" };

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

async function fetchJsonWithTimeout<T>(
  url: string,
  token: string,
  timeoutMs: number
): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: "GET",
      headers: {
        "X-Auth-Token": token,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      return null;
    }
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverInstances(timeoutMs = 800): Promise<AliveInstance[]> {
  const dir = getInstancesDir();
  let entries: string[];
  try {
    entries = fs.readdirSync(dir).filter((name) => name.endsWith(".json"));
  } catch {
    return [];
  }

  const probes = entries.map(async (filename): Promise<AliveInstance | null> => {
    const fullPath = path.join(dir, filename);
    const record = readJsonSafe<InstanceRecord>(fullPath);
    if (
      !record ||
      record.protocolVersion !== PROTOCOL_VERSION ||
      typeof record.port !== "number" ||
      record.port <= 0 ||
      typeof record.token !== "string" ||
      record.token.length === 0
    ) {
      return null;
    }

    if (!isProcessAlive(record.pid)) {
      // Best-effort cleanup of stale discovery file from crashed IDE process
      try {
        fs.unlinkSync(fullPath);
      } catch {
        // Ignore cleanup races
      }
      return null;
    }

    const health = await fetchJsonWithTimeout<HealthResponse>(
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
        projects,
      },
      health,
      projects,
    };
  });

  const results = await Promise.all(probes);
  return results.filter((item): item is AliveInstance => item !== null);
}

function isSameOrChildPath(parentPath: string, childPath: string): boolean {
  if (parentPath === childPath) {
    return true;
  }
  const rel = path.relative(parentPath, childPath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function matchProjectForWorkspace(
  instances: AliveInstance[],
  workspacePath: string,
  binding: WorkspaceBinding | null
): MatchResult {
  if (binding?.mode === "disconnected") {
    return { status: "disconnected" };
  }

  if (binding?.mode === "manual" && binding.projectBasePath) {
    const targetNorm = normalizePath(binding.projectBasePath);
    // Prefer exact (pid, projectBasePath) match
    if (binding.pid) {
      for (const instance of instances) {
        if (instance.record.pid !== binding.pid) continue;
        const proj = instance.projects.find((p) => normalizePath(p.basePath) === targetNorm);
        if (proj) {
          return { status: "connected", mode: "manual", instance, project: proj };
        }
      }
    }
    // Fallback to same project path if IDE restarted with a new PID
    for (const instance of instances) {
      const proj = instance.projects.find((p) => normalizePath(p.basePath) === targetNorm);
      if (proj) {
        return { status: "connected", mode: "manual", instance, project: proj };
      }
    }
    return { status: "binding_stale", binding };
  }

  const wsNorm = normalizePath(workspacePath);
  const exactMatches: ProjectCandidate[] = [];
  const prefixMatches: Array<ProjectCandidate & { score: number }> = [];

  for (const instance of instances) {
    for (const project of instance.projects) {
      if (!project.basePath) continue;
      const projNorm = normalizePath(project.basePath);
      if (projNorm === wsNorm) {
        exactMatches.push({ instance, project });
      } else if (isSameOrChildPath(projNorm, wsNorm)) {
        // Workspace is inside the IDEA project (prefer deepest/most specific project root)
        prefixMatches.push({ instance, project, score: projNorm.length });
      } else if (isSameOrChildPath(wsNorm, projNorm)) {
        // IDEA project is a sub-folder inside the AGY workspace
        prefixMatches.push({ instance, project, score: wsNorm.length });
      }
    }
  }

  if (exactMatches.length === 1) {
    const winner = exactMatches[0]!;
    return { status: "connected", mode: "auto", instance: winner.instance, project: winner.project };
  }
  if (exactMatches.length > 1) {
    return { status: "ambiguous", candidates: exactMatches };
  }

  if (prefixMatches.length > 0) {
    const maxScore = Math.max(...prefixMatches.map((m) => m.score));
    const best = prefixMatches.filter((m) => m.score === maxScore);
    if (best.length === 1) {
      const winner = best[0]!;
      return {
        status: "connected",
        mode: "auto",
        instance: winner.instance,
        project: winner.project,
      };
    }
    return {
      status: "ambiguous",
      candidates: best.map(({ instance, project }) => ({ instance, project })),
    };
  }

  return { status: "unmatched" };
}

export async function fetchSelection(
  instance: AliveInstance,
  projectBasePath?: string,
  timeoutMs = 800
): Promise<SelectionResponse | null> {
  const query = projectBasePath ? `?project=${encodeURIComponent(projectBasePath)}` : "";
  return fetchJsonWithTimeout<SelectionResponse>(
    `http://127.0.0.1:${instance.record.port}/selection${query}`,
    instance.record.token,
    timeoutMs
  );
}
