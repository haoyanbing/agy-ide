import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  PROTOCOL_VERSION,
  discoverInstances,
  fetchSelection,
  matchProjectForWorkspace,
  writeJsonAtomic,
} from "../dist/lib.mjs";

let tmpHome;
let prevHome;
let servers = [];

function startMockIdeServer({ token, projects, selectionHandler }) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.headers["x-auth-token"] !== token) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            protocolVersion: PROTOCOL_VERSION,
            pid: process.pid,
            ideName: "IntelliJ IDEA",
            ideVersion: "2026.3.1",
            paused: false,
            projects,
          })
        );
        return;
      }
      if (url.pathname === "/selection") {
        const projParam = url.searchParams.get("project");
        const payload = selectionHandler(projParam);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(payload));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, "127.0.0.1", () => {
      servers.push(server);
      const addr = server.address();
      resolve({ server, port: addr.port });
    });
  });
}

beforeEach(() => {
  prevHome = process.env.AGY_IDE_HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ide-client-test-"));
  process.env.AGY_IDE_HOME = tmpHome;
});

afterEach(async () => {
  for (const s of servers) {
    await new Promise((r) => s.close(r));
  }
  servers = [];
  if (prevHome === undefined) {
    delete process.env.AGY_IDE_HOME;
  } else {
    process.env.AGY_IDE_HOME = prevHome;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("discovery & matching", () => {
  it("discovers alive instance, rejects wrong token, and cleans stale PID files", async () => {
    const projectDir = path.join(tmpHome, "repo-a");
    fs.mkdirSync(projectDir, { recursive: true });
    const projects = [{ name: "repo-a", basePath: projectDir }];
    const token = "secret-token-123";
    const { port } = await startMockIdeServer({
      token,
      projects,
      selectionHandler: () => ({
        protocolVersion: PROTOCOL_VERSION,
        paused: false,
        project: projects[0],
        activeEditor: {
          filePath: path.join(projectDir, "Main.kt"),
          relativePath: "Main.kt",
          languageId: "kotlin",
          isInProject: true,
          cursor: { line: 5, column: 1 },
          selection: null,
        },
        reason: null,
      }),
    });

    // Valid live instance
    writeJsonAtomic(path.join(tmpHome, "instances", `${process.pid}.json`), {
      protocolVersion: PROTOCOL_VERSION,
      pid: process.pid,
      port,
      token,
      ideName: "IntelliJ IDEA",
      ideVersion: "2026.3.1",
      startedAt: new Date().toISOString(),
      projects,
    });

    // Stale dead PID instance
    const staleFile = path.join(tmpHome, "instances", "99999999.json");
    writeJsonAtomic(staleFile, {
      protocolVersion: PROTOCOL_VERSION,
      pid: 99999999,
      port: 1,
      token: "dead",
      ideName: "IntelliJ IDEA",
      ideVersion: "2026.3.1",
      startedAt: new Date().toISOString(),
      projects: [],
    });

    const instances = await discoverInstances(1000);
    assert.equal(instances.length, 1);
    assert.equal(instances[0].record.pid, process.pid);
    assert.equal(fs.existsSync(staleFile), false, "stale PID discovery file should be removed");

    const sel = await fetchSelection(instances[0], projectDir, 1000);
    assert.equal(sel?.activeEditor?.relativePath, "Main.kt");

    // Wrong token should fail with null (HTTP 401)
    const badInstance = {
      ...instances[0],
      record: { ...instances[0].record, token: "wrong-token" },
    };
    const unauthorized = await fetchSelection(badInstance, projectDir, 1000);
    assert.equal(unauthorized, null);
  });

  it("matches exact path, deepest parent project, manual override, and disconnected mode", () => {
    const rootDir = path.join(tmpHome, "mono");
    const subDir = path.join(rootDir, "service-a");
    const nestedDir = path.join(subDir, "src");
    fs.mkdirSync(nestedDir, { recursive: true });

    const fakeInstance = {
      record: { pid: 100, port: 1234, token: "t", protocolVersion: 1, ideName: "IDEA", ideVersion: "2026", startedAt: "", projects: [] },
      health: { protocolVersion: 1, pid: 100, ideName: "IDEA", ideVersion: "2026", paused: false, projects: [] },
      projects: [
        { name: "mono", basePath: rootDir },
        { name: "service-a", basePath: subDir },
      ],
    };

    // Subdirectory inside service-a prefers deepest project (service-a over mono)
    const subMatch = matchProjectForWorkspace([fakeInstance], nestedDir, null);
    assert.equal(subMatch.status, "connected");
    assert.equal(subMatch.project.name, "service-a");

    // Exact match on mono
    const exactMatch = matchProjectForWorkspace([fakeInstance], rootDir, null);
    assert.equal(exactMatch.status, "connected");
    assert.equal(exactMatch.project.name, "mono");

    // Manual override to mono even when inside service-a/src
    const manualMatch = matchProjectForWorkspace([fakeInstance], nestedDir, {
      mode: "manual",
      pid: 999, // simulates IDE restart PID change -> fallback by projectBasePath
      projectBasePath: rootDir,
      updatedAt: new Date().toISOString(),
    });
    assert.equal(manualMatch.status, "connected");
    assert.equal(manualMatch.mode, "manual");
    assert.equal(manualMatch.project.name, "mono");

    // Disconnected binding blocks auto-match
    const disconnected = matchProjectForWorkspace([fakeInstance], rootDir, {
      mode: "disconnected",
      updatedAt: new Date().toISOString(),
    });
    assert.equal(disconnected.status, "disconnected");
  });
});
