---
name: ide
description: Manage IntelliJ Platform IDE connection (/ide) — view connection status, list open IDEA projects, switch or bind a project, disconnect automatic selection sync, or inspect the current live selection.
---

# `/ide` — IntelliJ IDEA Bridge

Connects the current Antigravity CLI workspace to a running IntelliJ Platform IDE (IntelliJ IDEA, GoLand, WebStorm, PyCharm, etc.) running the **AGY IDE** plugin.

Once connected (automatically by workspace path or explicitly via `/ide`), the active editor file and selection/cursor position are automatically injected into turns whenever they change.

## Usage Patterns

Always pass the current active workspace absolute path as `workspacePath` when calling the `agy-ide-bridge` MCP tools.

1. **`/ide` or `/ide status`**
   - Call `ide_status` with `{ workspacePath }` and `ide_list`.
   - Report concisely:
     - Connection state (`connected (auto)`, `connected (manual)`, `disconnected`, `ambiguous`, or `unmatched`).
     - Connected IDE name/version, project name/path, and current active editor (`file:start-end` or cursor line) if available.
     - If unbound or ambiguous and open IDEA projects exist, list the available projects and ask which one to bind (or offer `/ide <project>`).
     - If no running IDE instance is found, remind the user to install/enable the **AGY IDE** plugin in IntelliJ IDEA and ensure IDEA is open.

2. **`/ide <project-name-or-path>` or `/ide connect <target>`**
   - Call `ide_connect` with `{ workspacePath, target }`.
   - Confirm the bound IDE instance and project path.

3. **`/ide auto`**
   - Call `ide_connect` with `{ workspacePath, mode: "auto" }`.
   - Confirm automatic workspace-path matching is restored and show the resolved status.

4. **`/ide disconnect` or `/ide off`**
   - Call `ide_disconnect` with `{ workspacePath }`.
   - Confirm automatic IDE selection syncing is paused for this workspace.

5. **`/ide selection`**
   - Call `ide_get_selection` with `{ workspacePath }`.
   - Display the current active file, cursor/selection range, and snippet summary.
