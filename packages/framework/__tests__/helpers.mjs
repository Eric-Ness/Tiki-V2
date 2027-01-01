/** Shared helpers for the script tests: temp dirs, script runs, injected faults. */
import { after, mock } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import childProcess, { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const SCRIPTS = path.resolve(here, "..", "scripts");
const FAULTS = pathToFileURL(path.join(here, "fixtures", "faults.mjs")).href;

const dirs = [];
after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

export function tmpDir(prefix = "tiki-cov") {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`)));
  dirs.push(d);
  return d;
}

export function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
  return file;
}

export const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf-8"));

/** A temp project with a `.git` folder and `.tiki/` seeded from `files` (relative path -> content). */
export function project(files = {}) {
  const root = tmpDir();
  fs.mkdirSync(path.join(root, ".git"));
  const tiki = path.join(root, ".tiki");
  fs.mkdirSync(tiki);
  for (const [rel, content] of Object.entries(files)) write(path.join(tiki, rel), content);
  return { root, tiki, file: (rel) => path.join(tiki, rel), json: (rel) => readJson(path.join(tiki, rel)) };
}

/**
 * Run a script as a child process. `faults` are applied before it loads, see
 * fixtures/faults.mjs.
 */
export function run(script, args = [], { faults, env, ...opts } = {}) {
  const file = path.isAbsolute(script) ? script : path.join(SCRIPTS, script);
  const r = spawnSync(process.execPath, [...(faults ? ["--import", FAULTS] : []), file, ...args], {
    encoding: "utf-8",
    windowsHide: true,
    ...opts,
    env: { ...process.env, ...env, ...(faults ? { TIKI_TEST_FAULTS: JSON.stringify(faults) } : {}) },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** Replace `object[method]` of a built-in module for this test, named imports included. */
function mockBuiltin(t, object, method, impl) {
  const mocked = t.mock.method(object, method, impl);
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  });
  return mocked;
}

/** Make `fs[method]` throw `code` for paths matching `match`, for the rest of the test. */
export function failFs(t, method, match, code = "EIO") {
  const real = fs[method];
  return mockBuiltin(t, fs, method, (target, ...rest) => {
    if (match.test(String(target))) throw Object.assign(new Error(`${code}: injected ${method}`), { code });
    return real(target, ...rest);
  });
}

/** Answer every spawnSync call of this test with `answer(command, args, options)`. */
export const fakeSpawn = (t, answer) => mockBuiltin(t, childProcess, "spawnSync", answer);

/** Pretend to run on `platform` for the rest of the test. */
export function onPlatform(t, platform) {
  const real = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...real, value: platform });
  t.after(() => Object.defineProperty(process, "platform", real));
}

/** Run `fn` with process.exit turned into an exception; returns { code, err }. */
export function captureExit(fn) {
  let err = "";
  const exit = mock.method(process, "exit", (code) => {
    throw Object.assign(new Error("exit"), { exitCode: code });
  });
  const stderr = mock.method(process.stderr, "write", (s) => ((err += s), true));
  try {
    const value = fn();
    return { code: null, err, value };
  } catch (e) {
    if (e.exitCode === undefined) throw e;
    return { code: e.exitCode, err };
  } finally {
    exit.mock.restore();
    stderr.mock.restore();
  }
}
