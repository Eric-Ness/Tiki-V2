#!/usr/bin/env node
// Runs the Rust tests and measures which lines of the desktop backend they reach.
//
// Usage: node scripts/rust-coverage.mjs [lowest accepted percentage, default 100]
// Needs the official LLVM tools once: rustup component add llvm-tools
//
// Counted: production lines. Left out: test modules and test files, and app.rs,
// which needs a running app window (see its header). Code for another operating
// system is not compiled, so it is not counted either.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const crate = resolve(dirname(fileURLToPath(import.meta.url)), "../apps/desktop/src-tauri");
const target = join(crate, "target", "coverage");
const profiles = join(target, "profiles");
const exe = process.platform === "win32" ? ".exe" : "";
const SKIPPED = /^src\/(app|main|ipc_path_guard|test_support|.*_tests|github\/fake_cli)\.rs$/;

function run(command, args, options = {}) {
  const r = spawnSync(command, args, { cwd: crate, encoding: "utf-8", maxBuffer: 2 ** 30, ...options });
  if (r.status === 0) return r.stdout;
  console.error(r.error?.message ?? r.stderr ?? "");
  console.error(`${command} failed`);
  process.exit(1);
}

/** Line ranges of the `#[cfg(test)] mod x { ... }` blocks. */
function testModules(source) {
  const lines = source.split(/\r?\n/);
  const ranges = [];
  lines.forEach((line, i) => {
    if (line === "#[cfg(test)]" && lines[i + 1].endsWith("{")) ranges.push([i + 1, lines.indexOf("}", i) + 1]);
  });
  return ranges;
}

rmSync(profiles, { recursive: true, force: true });
mkdirSync(profiles, { recursive: true });
const messages = run("cargo", ["test", "--lib", "--tests", "--no-run", "--message-format=json"], {
  stdio: ["ignore", "pipe", "inherit"],
  env: { ...process.env, RUSTFLAGS: "-C instrument-coverage", CARGO_TARGET_DIR: target, LLVM_PROFILE_FILE: join(profiles, "build-%p-%m.profraw") },
});
const binaries = messages
  .split("\n")
  .filter((line) => line.includes('"compiler-artifact"'))
  .map((line) => JSON.parse(line))
  .filter((m) => m.executable && m.profile.test)
  .map((m) => m.executable);
rmSync(profiles, { recursive: true, force: true });
for (const binary of binaries) {
  run(binary, [], { stdio: "inherit", env: { ...process.env, CARGO_MANIFEST_DIR: crate, LLVM_PROFILE_FILE: join(profiles, "%p-%m.profraw") } });
}

const host = /host: (.*)/.exec(run("rustc", ["-vV"]))[1];
const tools = join(run("rustc", ["--print", "sysroot"]).trim(), "lib", "rustlib", host, "bin");
const list = join(target, "profiles.txt");
const merged = join(target, "merged.profdata");
writeFileSync(list, readdirSync(profiles).map((f) => join(profiles, f)).join("\n"));
run(join(tools, `llvm-profdata${exe}`), ["merge", "-sparse", "-f", list, "-o", merged]);
const objects = binaries.slice(1).flatMap((b) => ["-object", b]);
const lcov = run(join(tools, `llvm-cov${exe}`), ["export", binaries[0], ...objects, `-instr-profile=${merged}`, "-format=lcov"]);

let total = 0;
let reached = 0;
for (const record of lcov.split("end_of_record")) {
  const file = /^SF:(.*)$/m.exec(record)?.[1].trim();
  const name = file && relative(crate, file).replaceAll("\\", "/");
  if (!name?.startsWith("src/") || SKIPPED.test(name)) continue;
  const tests = testModules(readFileSync(file, "utf-8"));
  const lines = [...record.matchAll(/^DA:(\d+),(\d+)/gm)]
    .map((m) => ({ line: Number(m[1]), hits: Number(m[2]) }))
    .filter(({ line }) => !tests.some(([from, to]) => line >= from && line <= to));
  const missed = lines.filter((l) => l.hits === 0).map((l) => l.line);
  total += lines.length;
  reached += lines.length - missed.length;
  if (missed.length) console.log(`${name}: not reached: ${missed.join(", ")}`);
}
const percent = (100 * reached) / total;
const lowest = Number(process.argv[2] ?? 100);
console.log(`Rust line coverage: ${percent.toFixed(2)}% (${reached}/${total}), at least ${lowest}% required`);
process.exitCode = percent >= lowest ? 0 : 1;
