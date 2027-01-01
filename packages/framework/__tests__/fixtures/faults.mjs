/**
 * Preload (`node --import`) that injects failures a test cannot produce
 * portably. TIKI_TEST_FAULTS is JSON:
 *   { fs: [{ fn, match, code? | returns? }], cwd: true, platform: "linux",
 *     spawn: [{ match, status?, stdout?, stderr?, error? }] }
 * `spawn` answers spawnSync calls whose "command args" match; the first hit wins.
 */
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const faults = JSON.parse(process.env.TIKI_TEST_FAULTS);
delete process.env.TIKI_TEST_FAULTS;

for (const { fn, match, code = "EIO", returns } of faults.fs ?? []) {
  const real = fs[fn];
  const re = new RegExp(match);
  fs[fn] = (target, ...rest) => {
    if (re.test(String(target))) {
      if (returns !== undefined) return returns;
      throw Object.assign(new Error(`${code}: injected ${fn}`), { code });
    }
    return real(target, ...rest);
  };
}
if (faults.spawn) {
  const real = childProcess.spawnSync;
  childProcess.spawnSync = (command, args, options) => {
    const hit = faults.spawn.find((s) => new RegExp(s.match).test([command, ...args].join(" ")));
    if (!hit) return real(command, args, options);
    const { status = 0, stdout = "", stderr = "", error } = hit;
    return { status, stdout, stderr, ...(error ? { error: new Error(error) } : {}) };
  };
}
syncBuiltinESMExports();
if (faults.cwd) {
  process.cwd = () => {
    throw new Error("ENOENT: cwd is gone");
  };
}
if (faults.platform) Object.defineProperty(process, "platform", { value: faults.platform });
