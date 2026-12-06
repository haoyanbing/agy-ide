import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION, isProcessAlive, writeJsonAtomic } from "../dist/lib.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STATUSLINE_BIN = path.resolve(__dirname, "../dist/statusline.mjs");

let tmpHome;
let projectDir;
let server;
let activeEditorState;

function runStatusline(payload, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const child = spawn(process.execPath, [STATUSLINE_BIN], {
      env: { ...process.env, AGY_IDE_HOME: tmpHome, ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, elapsedMs: Date.now() - start }));
    child.stdin.end(JSON.stringify(payload));
  });
}

async function waitFor(predicate, timeoutMs = 4000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val) {
      return val;
    }
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

beforeEach(async () => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ide-statusline-test-"));
  projectDir = path.join(tmpHome, "demo");
  fs.mkdirSync(projectDir, { recursive: true });
  const projects = [{ name: "demo", basePath: projectDir }];
  const token = "sl-token";

  activeEditorState = {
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
  };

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
          activeEditor: activeEditorState,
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
  // Ensure any watcher spawned in tests is terminated before removing tmpHome
  const watchersDir = path.join(tmpHome, "watchers");
  try {
    for (const file of fs.readdirSync(watchersDir)) {
      const lock = JSON.parse(fs.readFileSync(path.join(watchersDir, file), "utf8"));
      if (lock?.watcherPid > 0 && isProcessAlive(lock.watcherPid)) {
        try {
          process.kill(lock.watcherPid, "SIGTERM");
        } catch {
          // Ignore
        }
      }
    }
  } catch {
    // Ignore if watchers dir does not exist
  }

  if (server) {
    await new Promise((r) => server.close(r));
    server = undefined;
  }
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe("statusline script", () => {
  it("prints active file and selection range for connected workspace", async () => {
    const out = await runStatusline({ cwd: projectDir });

    assert.equal(out.code, 0);
    assert.equal(out.stdout.trim(), "\x1b[38;2;56;189;248m● idea Main.kt:15-22 (8L)\x1b[0m");
    assert.equal(fs.existsSync(path.join(tmpHome, "watchers")), false);
  });

  it("respects AGY_IDE_STATUSLINE_WATCH=0 opt-out", async () => {
    const out = await runStatusline(
      { cwd: projectDir, session_id: "sess-1" },
      { AGY_IDE_STATUSLINE_WATCH: "0", AGY_IDE_WATCH_PID: String(process.pid) }
    );

    assert.equal(out.code, 0);
    assert.equal(fs.existsSync(path.join(tmpHome, "watchers")), false);
  });

  it(
    "signals SIGWINCH on selection change, ignores same-line column moves, and exits with host",
    { skip: process.platform === "win32" },
    async () => {
      // Dummy host process recording SIGWINCH deliveries
      const host = spawn(
        process.execPath,
        [
          "-e",
          'process.on("SIGWINCH", () => process.stdout.write("WINCH\\n")); console.log("READY"); setInterval(() => {}, 10000);',
        ],
        { stdio: ["ignore", "pipe", "pipe"] }
      );

      let ready = false;
      let winchCount = 0;
      host.stdout.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        if (text.includes("READY")) ready = true;
        const matches = text.match(/WINCH/g);
        if (matches) winchCount += matches.length;
      });

      try {
        assert.equal(await waitFor(() => ready, 3000), true);

        const watchEnv = {
          AGY_IDE_WATCH_PID: String(host.pid),
          AGY_IDE_WATCH_INTERVAL_MS: "300",
        };
        const out1 = await runStatusline({ cwd: projectDir, session_id: "sess-1" }, watchEnv);
        assert.equal(out1.code, 0);
        assert.ok(out1.elapsedMs < 1500, `statusline exited slowly: ${out1.elapsedMs}ms`);

        const lockFile = path.join(tmpHome, "watchers", `agy-${host.pid}.json`);
        assert.equal(await waitFor(() => fs.existsSync(lockFile), 2000), true);
        const lock1 = JSON.parse(fs.readFileSync(lockFile, "utf8"));
        assert.ok(lock1.watcherPid > 0 && isProcessAlive(lock1.watcherPid));

        // Second invocation must reuse the existing single watcher
        const out2 = await runStatusline({ cwd: projectDir, session_id: "sess-1" }, watchEnv);
        assert.equal(out2.code, 0);
        const lock2 = JSON.parse(fs.readFileSync(lockFile, "utf8"));
        assert.equal(lock2.watcherPid, lock1.watcherPid);

        // Moving cursor column on the same line (with no selection change) should NOT signal
        activeEditorState = {
          ...activeEditorState,
          cursor: { line: 15, column: 9 },
        };
        await new Promise((r) => setTimeout(r, 700));
        assert.equal(winchCount, 0);

        // Changing selected lines MUST trigger SIGWINCH
        activeEditorState = {
          ...activeEditorState,
          selection: {
            ...activeEditorState.selection,
            startLine: 30,
            endLine: 35,
            totalLines: 6,
          },
        };
        assert.equal(await waitFor(() => winchCount >= 1, 2500), true);
        const countAfterChange = winchCount;

        // Stable selection should not keep firing SIGWINCH
        await new Promise((r) => setTimeout(r, 700));
        assert.equal(winchCount, countAfterChange);

        // Exiting host must cause watcher to self-terminate and clean up its lock file
        host.kill("SIGTERM");
        await new Promise((resolve) => host.once("close", resolve));

        assert.equal(
          await waitFor(() => !isProcessAlive(lock1.watcherPid) && !fs.existsSync(lockFile), 3000),
          true
        );
      } finally {
        if (host.exitCode === null) {
          host.kill("SIGKILL");
        }
      }
    }
  );
});
