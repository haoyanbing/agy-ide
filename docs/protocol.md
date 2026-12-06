# AGY IDE Bridge Protocol (v1)

Local loopback IPC protocol between the **AGY IDE** JetBrains plugin (`agy-ide-jetbrains`) and the **agy-ide** Antigravity CLI plugin (`agy-ide`).

## 1. Runtime State Directory

Base directory: `~/.agy-ide` (overridable via `AGY_IDE_HOME` environment variable).

- Directory permissions: `0700` (owner only on POSIX)
- File permissions: `0600` (owner read/write only on POSIX)

```text
~/.agy-ide/
├── instances/
│   └── <pid>.json          # One discovery file per running IDE process
├── bindings/
│   └── ws-<sha256>.json    # Per-workspace explicit /ide binding override
├── sessions/
│   └── conv-<sha256>.json  # Per-conversation PreInvocation deduplication snapshot
└── watchers/
    └── agy-<pid>.json      # Per-AGY-process single-instance statusLine watcher lock
```

## 2. Instance Discovery File (`instances/<pid>.json`)

Written atomically (temp file + rename) by the JetBrains plugin when the local HTTP bridge starts or when open projects / pause state change. Removed on IDE shutdown.

```json
{
  "protocolVersion": 1,
  "pid": 12345,
  "port": 54321,
  "token": "64-char-hex-random-token",
  "ideName": "IntelliJ IDEA",
  "ideVersion": "2026.3.1",
  "startedAt": "2026-12-05T12:00:00Z",
  "updatedAt": "2026-12-05T12:05:00Z",
  "paused": false,
  "projects": [
    {
      "name": "agy-ide",
      "basePath": "/Users/haoyanbing/project/mine/agy-ide"
    }
  ]
}
```

Clients verify liveness by checking process existence (`pid`) and probing `GET /health`. Stale files for dead PIDs are ignored and cleaned up best-effort.

## 3. Loopback HTTP API

- Bind address: strictly `127.0.0.1` on an OS-assigned ephemeral port.
- Authentication: every request requires `X-Auth-Token: <token>` matched in constant time. Missing or invalid tokens return `401 Unauthorized`.

### `GET /health`

Returns instance metadata and currently open projects.

```json
{
  "protocolVersion": 1,
  "pid": 12345,
  "ideName": "IntelliJ IDEA",
  "ideVersion": "2026.3.1",
  "paused": false,
  "projects": [
    {
      "name": "agy-ide",
      "basePath": "/Users/haoyanbing/project/mine/agy-ide"
    }
  ]
}
```

### `GET /selection?project=<url-encoded-basePath>`

Returns the live in-memory active editor and selection/cursor snapshot for the requested project (or the most recently focused open project when `project` is omitted).

```json
{
  "protocolVersion": 1,
  "paused": false,
  "project": {
    "name": "agy-ide",
    "basePath": "/Users/haoyanbing/project/mine/agy-ide"
  },
  "activeEditor": {
    "filePath": "/Users/haoyanbing/project/mine/agy-ide/src/Main.kt",
    "relativePath": "src/Main.kt",
    "languageId": "kotlin",
    "isInProject": true,
    "cursor": {
      "line": 42,
      "column": 12
    },
    "selection": {
      "startLine": 42,
      "startColumn": 1,
      "endLine": 68,
      "endColumn": 2,
      "text": "fun main() { ... }",
      "truncated": false,
      "totalLines": 27,
      "totalBytes": 812
    },
    "updatedAt": "2026-12-05T12:05:10.123Z"
  },
  "reason": null
}
```

Field semantics:
- `cursor.line`, `cursor.column`, `selection.startLine`, `selection.startColumn`, `selection.endLine`, `selection.endColumn` are **1-based**.
- `selection` is `null` when no text is selected (cursor-only mode).
- `activeEditor` is `null` when no file editor is focused, the service is paused, or the file is outside the project boundary with `allowExternalFiles = false`. `reason` explains why: `"paused" | "no_editor" | "external_file_blocked" | "project_not_found" | null`.
- `selection.text` reflects the live in-memory `Document` (including unsaved edits), truncated to configured limits (default `500` lines / `20480` bytes).

## 4. Workspace Matching & Binding Rules

Given an AGY CLI workspace path:
1. Normalize paths via `realpath` (fallback to `path.resolve`).
2. Check workspace binding override (`bindings/ws-<sha256>.json`):
   - `mode: "disconnected"` -> do not sync.
   - `mode: "manual"` -> resolve matching `(pid, projectBasePath)` if still alive (or fall back to same `projectBasePath` across alive instances if IDEA restarted).
3. Default `mode: "auto"`:
   - Exact normalized path match wins.
   - Otherwise, longest ancestor/descendant path prefix match.
   - Connect automatically only when a single unique match exists; if 0 or multiple projects tie, leave unbound for explicit `/ide` selection.
