import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION, writeJsonAtomic } from "../dist/lib.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_BIN = path.resolve(__dirname, "../dist/mcp.mjs");

let tmpHome;
let projectDir;
let server;

beforeEach(async () => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ide-mcp-test-"));
  projectDir = path.join(tmpHome, "svc");
  fs.mkdirSync(projectDir, { recursive: true });
  const projects = [{ name: "svc", basePath: projectDir }];
  const token = "mcp-secret";

  server = http.createServer((req, res) => {
    if (req.headers["x-auth-token"] !== token) {
      res.writeHead(401);
      res.end();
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
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          protocolVersion: PROTOCOL_VERSION,
          paused: false,
          project: projects[0],
          activeEditor: {
            filePath: path.join(projectDir, "Service.java"),
            relativePath: "Service.java",
            languageId: "java",
            isInProject: true,
            cursor: { line: 7, column: 2 },
            selection: {
              startLine: 7,
              startColumn: 1,
              endLine: 9,
              endColumn: 2,
              text: "void run() {\n  ok();\n}",
              truncated: false,
              totalLines: 3,
              totalBytes: 22,
            },
          },
          reason: null,
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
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
});

afterEach(async () => {
  if (server) {
    await new Promise((r) => server.close(r));
    server = undefined;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("stdio MCP server", () => {
  it("lists tools and serves ide_status, ide_get_selection, ide_disconnect, ide_connect", async () => {
    const child = spawn(process.execPath, [MCP_BIN], {
      env: { ...process.env, AGY_IDE_HOME: tmpHome },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const pending = new Map();
    let buffer = "";
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      }
    });

    const rpc = (id, method, params = {}) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 5000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      const init = await rpc(1, "initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test", version: "1.0.0" },
      });
      assert.equal(init.result.serverInfo.name, "agy-ide-bridge");
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

      const listTools = await rpc(2, "tools/list");
      const toolNames = listTools.result.tools.map((t) => t.name).sort();
      assert.deepEqual(toolNames, [
        "ide_connect",
        "ide_disconnect",
        "ide_get_selection",
        "ide_list",
        "ide_status",
      ]);

      const statusRes = await rpc(3, "tools/call", {
        name: "ide_status",
        arguments: { workspacePath: projectDir },
      });
      const statusJson = JSON.parse(statusRes.result.content[0].text);
      assert.equal(statusJson.status, "connected");
      assert.equal(statusJson.activeEditor.relativePath, "Service.java");

      const discRes = await rpc(4, "tools/call", {
        name: "ide_disconnect",
        arguments: { workspacePath: projectDir },
      });
      assert.equal(JSON.parse(discRes.result.content[0].text).action, "disconnected");

      const statusAfterDisc = await rpc(5, "tools/call", {
        name: "ide_status",
        arguments: { workspacePath: projectDir },
      });
      assert.equal(JSON.parse(statusAfterDisc.result.content[0].text).status, "disconnected");

      const autoRes = await rpc(6, "tools/call", {
        name: "ide_connect",
        arguments: { workspacePath: projectDir, mode: "auto" },
      });
      assert.equal(JSON.parse(autoRes.result.content[0].text).status, "connected");
    } finally {
      child.kill();
    }
  });
});
