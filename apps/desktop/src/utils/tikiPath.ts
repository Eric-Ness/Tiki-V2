/**
 * The ONE place the frontend builds a project's `.tiki` path (#313).
 *
 * Call sites used to write `${project.path}/.tiki` by hand, and one wrote
 * `\\.tiki` (Windows-only). Rust's `resolve_tiki_path` errors when an IPC call
 * arrives without a path, so a missing project gives `undefined` here and the
 * caller skips the call instead of the backend guessing from its cwd.
 *
 * A forward slash works on every OS, Windows included. Trailing separators on
 * the project path are dropped so `C:\proj\` and `C:\proj` give one path.
 * Guarded by `utils/__tests__/tikiPathGuard.test.ts`.
 */
export function tikiPathFor(
  project: { path: string } | string | null | undefined,
): string | undefined {
  const root = typeof project === "string" ? project : project?.path;
  if (!root || !root.trim()) return undefined;
  const trimmed = root.replace(/[\\/]+$/, "");
  // A bare root ("/" or "C:\") trims to "" or "C:"; both still resolve.
  return `${trimmed}/.tiki`;
}
