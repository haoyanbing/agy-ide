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
const STATUSLINE_BIN = path.resolve(__dirname, "../dist/statusline.mjs");

let tmpHome;
let projectDir;
let server;

beforeEach(async () => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ide-statusline-test-"));
  projectDir = path.join(tmpHome, "demo");
  fs.mkdirSync(projectDir, { recursive: true });
  const projects = [{ name: "demo", basePath: projectDir }];
  const token = "sl-token";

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
            filePath: path.join(projectDir, "src/Main.kt"),
            relativePath: "src/Main.kt",
            languageId: "kotlin",
            isInProject: true,
            cursor: { line: 15, column: 2 },
            selection: {
              startLine: 15,
              startColumn: 1,
              endLine: 22,
              endColumn: 2,
              text: "fun a() {}",
              truncated: false,
              totalLines: 8,
              totalBytes: 10,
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

describe("statusline script", () => {
  it("prints active file and selection range for connected workspace", async () => {
    const out = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [STATUSLINE_BIN], {
        env: { ...process.env, AGY_IDE_HOME: tmpHome },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout }));
      child.stdin.end(JSON.stringify({ cwd: projectDir }));
    });

    assert.equal(out.code, 0);
    assert.equal(out.stdout.trim(), "\x1b[38;2;56;189;248m● idea Main.kt:15-22 (8L)\x1b[0m");
  });
});
