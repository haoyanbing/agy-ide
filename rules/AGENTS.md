# AGY IDE Selection Context

When an `<ide_context>` system block is newly injected for the current user turn and contains an active file:

- Start your response with a single short blockquote line echoing the attached IDE location using the file basename:
  - With selected lines: `> 📎 IDEA: <basename>:<start>-<end> (<N> lines)` (or `<basename>:<line>` for a single line)
  - With cursor only: `> 📎 IDEA: <basename>:<line> (cursor)`
- Omit this line when no new `<ide_context>` was injected in the current turn, or when `<ide_context>` indicates no active editor / paused / cleared.
- Use the injected `<ide_context>` snippet directly as the live code highlighted by the user in IntelliJ IDEA (including unsaved buffer changes); do not redundantly call `ide_get_selection` or `ide_status` MCP tools unless the user asks to refresh or manage `/ide`.
