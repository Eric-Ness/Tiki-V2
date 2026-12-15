/// <reference types="node" />
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { tikiPathFor } from "../tikiPath";

/**
 * One `.tiki` path builder (#313).
 *
 * Call sites used to build `${project.path}/.tiki` by hand; DependencyGraph
 * built `\\.tiki` (Windows-only, #125). Rust's `resolve_tiki_path` now errors
 * on a missing path instead of reading the desktop's cwd, so the frontend
 * must pass a real path, built in one place. This scan fails on any inline
 * `.tiki` path construction outside utils/tikiPath.ts, and on any call to
 * the removed cwd-based `get_tiki_path` command.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
// __tests__ -> utils -> src
const srcDir = path.resolve(here, "..", "..");

const HELPER = path.join("utils", "tikiPath.ts");

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) {
      if (name === "__tests__") continue;
      walk(full, out);
    } else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

/** Drop comments so prose about `.tiki/` paths does not trip the scan. */
function codeLines(source: string): { line: string; n: number }[] {
  const out: { line: string; n: number }[] = [];
  let inBlock = false;
  source.split("\n").forEach((raw, i) => {
    let line = raw;
    if (inBlock) {
      const end = line.indexOf("*/");
      if (end === -1) return;
      line = line.slice(end + 2);
      inBlock = false;
    }
    line = line.replace(/\/\*.*?\*\//g, "");
    const start = line.indexOf("/*");
    if (start !== -1) {
      inBlock = true;
      line = line.slice(0, start);
    }
    const slash = line.search(/(^|[^:])\/\//);
    if (slash !== -1) line = line.slice(0, slash + 1);
    out.push({ line, n: i + 1 });
  });
  return out;
}

const PATTERNS: RegExp[] = [
  // `${root}/.tiki`, `${root}\\.tiki`
  /\$\{[^}]*\}\s*(?:\\|\/)+\.tiki\b/,
  // root + "/.tiki", "\\.tiki"
  /["'`](?:\\|\/)+\.tiki\b/,
  // join(root, ".tiki")
  /["'`]\.tiki["'`]/,
  // the removed cwd command
  /["'`]get_tiki_path["'`]/,
];

export function findInlineTikiPaths(source: string): number[] {
  return codeLines(source)
    .filter(({ line }) => PATTERNS.some((re) => re.test(line)))
    .map(({ n }) => n);
}

describe("tikiPathFor", () => {
  it("builds a forward-slash .tiki path from a project or a path string", () => {
    expect(tikiPathFor({ path: "/home/me/proj" })).toBe("/home/me/proj/.tiki");
    expect(tikiPathFor("C:\\Users\\me\\proj")).toBe("C:\\Users\\me\\proj/.tiki");
  });

  it("drops trailing separators", () => {
    expect(tikiPathFor("C:\\proj\\")).toBe("C:\\proj/.tiki");
    expect(tikiPathFor("/proj//")).toBe("/proj/.tiki");
  });

  it("gives undefined without a project, so callers skip the IPC call", () => {
    expect(tikiPathFor(null)).toBeUndefined();
    expect(tikiPathFor(undefined)).toBeUndefined();
    expect(tikiPathFor("")).toBeUndefined();
    expect(tikiPathFor({ path: "  " })).toBeUndefined();
  });
});

describe("inline .tiki path guard (#313)", () => {
  it("catches the forms it bans", () => {
    expect(findInlineTikiPaths("const p = `${activeProject.path}\\\\.tiki`;")).toEqual([1]);
    expect(findInlineTikiPaths("const p = `${root}/.tiki`;")).toEqual([1]);
    expect(findInlineTikiPaths('const p = root + "/.tiki";')).toEqual([1]);
    expect(findInlineTikiPaths('const p = join(root, ".tiki");')).toEqual([1]);
    expect(findInlineTikiPaths('await invoke<string>("get_tiki_path");')).toEqual([1]);
  });

  it("ignores comments and UI text", () => {
    expect(findInlineTikiPaths("// built as `${root}/.tiki`")).toEqual([]);
    expect(findInlineTikiPaths("<p>No .tiki directory found.</p>")).toEqual([]);
    expect(findInlineTikiPaths('state: ".tiki/state.json",')).toEqual([]);
  });

  it("finds no inline .tiki path construction outside utils/tikiPath.ts", () => {
    const offenders: string[] = [];
    for (const file of walk(srcDir)) {
      const rel = path.relative(srcDir, file);
      if (rel === HELPER) continue;
      for (const n of findInlineTikiPaths(readFileSync(file, "utf8"))) {
        offenders.push(`${rel.replace(/\\/g, "/")}:${n}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
