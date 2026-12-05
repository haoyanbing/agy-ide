import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION, handlePreInvocation, writeJsonAtomic } from "../dist/lib.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOOK_BIN = path.resolve(__dirname, "../dist/hook.mjs");

let tmpHome;
let prevHome;
let projectDir;
let mockState;
let server;

function startServer(token, projects) {
  return new Promise((resolve) => {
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
        res.end(JSON.stringify(mockState));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, "127.0.0.1", () => {
      resolve(server.address().port);
    });
  });
}

beforeEach(async () => {
  prevHome = process.env.AGY_IDE_HOME;
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ide-hook-test-"));
  process.env.AGY_IDE_HOME = tmpHome;

  projectDir = path.join(tmpHome, "demo-app");
  fs.mkdirSync(projectDir, { recursive: true });
  const projects = [{ name: "demo-app", basePath: projectDir }];
  const token = "hook-test-token";

  mockState = {
    protocolVersion: PROTOCOL_VERSION,
    paused: false,
    project: projects[0],
    activeEditor: {
      filePath: path.join(projectDir, "src/App.kt"),
      relativePath: "src/App.kt",
      languageId: "kotlin",
      isInProject: true,
      cursor: { line: 10, column: 5 },
      selection: {
        startLine: 10,
        startColumn: 1,
        endLine: 12,
        endColumn: 2,
        text: "fun greet() {\n  println(\"```hi```\")\n}",
        truncated: false,
        totalLines: 3,
        totalBytes: 38,
      },
    },
    reason: null,
  };

  const port = await startServer(token, projects);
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
  if (prevHome === undefined) {
    delete process.env.AGY_IDE_HOME;
  } else {
    process.env.AGY_IDE_HOME = prevHome;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("PreInvocation hook", () => {
  it("injects once on new selection, skips tool loops and unchanged turns, updates on change/clear/compact", async () => {
    const convId = "conv-test-1";

    // Turn 1, invocation 0 -> injects selection + safe 4-backtick fence without metadata map
    const out1 = await handlePreInvocation({
      conversationId: convId,
      workspacePaths: [projectDir],
      lastUserInput: "Explain this",
      invocationNum: 0,
      initialNumSteps: 1,
    });
    assert.equal(out1.injectSteps?.length, 1);
    const sys1 = out1.injectSteps[0].systemMessage;
    assert.match(sys1.systemMessage, /Selected lines: 10-12/);
    assert.match(sys1.systemMessage, /````kotlin/);
    assert.equal("metadata" in sys1, false, "must omit metadata map to avoid AGY CLI proto scrub panic");

    // Turn 1, invocation 1 (tool loop) -> skips
    const out1Loop = await handlePreInvocation({
      conversationId: convId,
      workspacePaths: [projectDir],
      lastUserInput: "Explain this",
      invocationNum: 1,
      initialNumSteps: 1,
    });
    assert.deepEqual(out1Loop, {});

    // Turn 2 with unchanged selection -> skips
    const out2Same = await handlePreInvocation({
      conversationId: convId,
      workspacePaths: [projectDir],
      lastUserInput: "Any edge cases?",
      invocationNum: 0,
      initialNumSteps: 5,
    });
    assert.deepEqual(out2Same, {});

    // Turn 3 with selection changed to cursor-only -> injects cursor update
    mockState.activeEditor.selection = null;
    mockState.activeEditor.cursor = { line: 42, column: 3 };
    const out3Cursor = await handlePreInvocation({
      conversationId: convId,
      workspacePaths: [projectDir],
      lastUserInput: "Look here",
      invocationNum: 0,
      initialNumSteps: 9,
    });
    assert.equal(out3Cursor.injectSteps?.length, 1);
    assert.match(out3Cursor.injectSteps[0].systemMessage.systemMessage, /Cursor position: line 42/);
    assert.equal("metadata" in out3Cursor.injectSteps[0].systemMessage, false);

    // Turn 4 after /compact (initialNumSteps dropped from 9 -> 2) -> re-injects even though selection unchanged
    const out4Compact = await handlePreInvocation({
      conversationId: convId,
      workspacePaths: [projectDir],
      lastUserInput: "Continue",
      invocationNum: 0,
      initialNumSteps: 2,
    });
    assert.equal(out4Compact.injectSteps?.length, 1);

    // Turn 5 editor closed -> notifies cleared once without user_markdown badge
    mockState.activeEditor = null;
    mockState.reason = "no_editor";
    const out5Closed = await handlePreInvocation({
      conversationId: convId,
      workspacePaths: [projectDir],
      lastUserInput: "Next question",
      invocationNum: 0,
      initialNumSteps: 6,
    });
    assert.equal(out5Closed.injectSteps?.length, 1);
    assert.equal(out5Closed.injectSteps[0].systemMessage.metadata, undefined);
    assert.match(out5Closed.injectSteps[0].systemMessage.systemMessage, /No active editor/);

    // Turn 6 still no editor -> silent {}
    const out6StillClosed = await handlePreInvocation({
      conversationId: convId,
      workspacePaths: [projectDir],
      lastUserInput: "Another question",
      invocationNum: 0,
      initialNumSteps: 10,
    });
    assert.deepEqual(out6StillClosed, {});
  });

  it("runs as CLI subprocess and fails open on malformed stdin", async () => {
    const runHookCli = (stdinText) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [HOOK_BIN], {
          env: { ...process.env, AGY_IDE_HOME: tmpHome },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        child.stdout.on("data", (d) => (stdout += d.toString()));
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, stdout }));
        child.stdin.end(stdinText);
      });

    const okRun = await runHookCli(
      JSON.stringify({
        conversationId: "conv-cli-1",
        workspacePaths: [projectDir],
        lastUserInput: "Hi",
        invocationNum: 0,
        initialNumSteps: 1,
      })
    );
    assert.equal(okRun.status, 0);
    const parsed = JSON.parse(okRun.stdout);
    assert.equal(parsed.injectSteps?.length, 1);

    const badRun = await runHookCli("{not valid json");
    assert.equal(badRun.status, 0);
    assert.deepEqual(JSON.parse(badRun.stdout), {});
  });
});
