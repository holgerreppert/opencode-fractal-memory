/**
 * The OpenCode command-execution tool is named `shell` in opencode 2.x
 * (the `bash` name belongs to pre-2.x versions — the last recorded `bash`
 * call in the registry was 2026-10-20, when the user upgraded). The plugin
 * is V2-only (`engines.opencode >= 2.0.0`), so hooks gate on `shell` and
 * tests use `shell` as the tool name — no cross-major aliasing.
 *
 * Every hook that filters command executions MUST use this helper so a
 * future rename is a one-line change (the old `tool === "bash"` gates went
 * silently dead on the v2 upgrade: command output compression, adaptive
 * pressure, rg-footgun guard and dedup were all dead until 2026-11-27).
 */
export function isCommandTool(tool: string | undefined): boolean {
  return tool === "shell";
}
