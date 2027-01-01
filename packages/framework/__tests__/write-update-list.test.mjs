/** scripts/write-update-list.mjs (latest.json for the desktop's updater), with a fake `gh`. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fakeSpawn, run, SCRIPTS, tmpDir, write } from "./helpers.mjs";
import { main } from "../../../scripts/write-update-list.mjs";

const ROOT = path.resolve(SCRIPTS, "../../..");
const SCRIPT = path.join(ROOT, "scripts/write-update-list.mjs");
const FILES = [
  "Tiki_2.0.0_amd64.AppImage",
  "Tiki_2.0.0_amd64.deb",
  "Tiki-2.0.0-1.x86_64.rpm",
  "Tiki_2.0.0_x64_en-US.msi",
  "Tiki_2.0.0_x64-setup.exe",
  "Tiki_x64.app.tar.gz",
  "Tiki_aarch64.app.tar.gz",
];

/**
 * A `gh` for release v2.0.0 with `names` as assets, next to `others`; records
 * its calls and the uploaded list. `isPrerelease` null: there is no release yet.
 */
function fakeGh(names, isPrerelease = true, others = [{ tagName: "v1.9.0", isLatest: true }]) {
  const assets = names.map((name) => ({ name, url: `https://dl/${name}` }));
  const calls = [];
  const gh = (args) => {
    calls.push((args[1] === "list" ? "list" : args.slice(1, 3).join(" ")) + (args[1] === "edit" ? ` ${args.slice(3).join(" ")}` : ""));
    if (args[1] === "list") return JSON.stringify([...(isPrerelease === null ? [] : [{ tagName: "v2.0.0", isPrerelease }]), ...others]);
    if (args[1] === "view") return JSON.stringify({ assets, body: "Notes" });
    if (args[1] === "create") gh.created = args;
    if (args[1] === "create" && gh.createFails) throw new Error("already exists");
    if (args[1] === "download") {
      for (const n of names) if (n.endsWith(".sig")) fs.writeFileSync(path.join(args.at(-1), n), `signed ${n}`);
    }
    if (args[1] === "upload") gh.uploaded = JSON.parse(fs.readFileSync(args[3], "utf-8"));
    return "";
  };
  return Object.assign(gh, { calls });
}
const complete = ["Tiki_x64.dmg", ...FILES.flatMap((f) => [f, `${f}.sig`])];

test("the list names every platform with its file and signature, then the release is published", () => {
  const gh = fakeGh(complete);
  assert.match(main(["v2.0.0"], gh), /^v2\.0\.0: update list written for .*darwin-aarch64/);
  const { version, notes, pub_date, platforms } = gh.uploaded;
  assert.deepEqual([version, notes, new Date(pub_date).toISOString()], ["2.0.0", "Notes", pub_date]);
  const files = Object.fromEntries(Object.entries(platforms).map(([k, v]) => [k, v.url.slice("https://dl/".length)]));
  const [appImage, deb, rpm, msi, exe, intel, apple] = FILES;
  assert.deepEqual(files, {
    "linux-x86_64": appImage, "linux-x86_64-appimage": appImage, "linux-x86_64-deb": deb, "linux-x86_64-rpm": rpm,
    "windows-x86_64": msi, "windows-x86_64-msi": msi, "windows-x86_64-nsis": exe,
    "darwin-x86_64": intel, "darwin-x86_64-app": intel, "darwin-aarch64": apple, "darwin-aarch64-app": apple,
  });
  for (const [name, { signature }] of Object.entries(platforms)) assert.equal(signature, `signed ${files[name]}.sig`);
  assert.deepEqual(gh.calls, ["view v2.0.0", "download v2.0.0", "upload v2.0.0", "list", "edit v2.0.0 --prerelease=false --latest=true"]);
});

test("only the newest version becomes the latest release", () => {
  for (const [others, latest] of [[[{ tagName: "v2.0.1", isLatest: true }], false], [[{ tagName: "v2.0.0", isLatest: true }], true], [[], true]]) {
    const gh = fakeGh(complete, true, others);
    main(["v2.0.0"], gh);
    assert.equal(gh.calls.at(-1), `edit v2.0.0 --prerelease=false --latest=${latest}`);
  }
});

test("a beta stays a pre-release", () => {
  const gh = fakeGh(complete);
  main(["v2.0.0-beta.1"], gh);
  assert.equal(gh.calls.at(-1), "upload v2.0.0-beta.1");
});

test("--hide makes a public release a pre-release; --reserve leaves a complete one public", () => {
  for (const [option, files, hides] of [["--hide", ["latest.json"], true], ["--reserve", [], true], ["--reserve", ["latest.json"], false]]) {
    const gh = fakeGh(files, false);
    assert.equal(main(["v2.0.0", option], gh), hides ? "v2.0.0: hidden until it is complete" : "v2.0.0: complete, left public");
    assert.deepEqual(gh.calls, ["list", "view v2.0.0", ...(hides ? ["edit v2.0.0 --prerelease"] : [])]);
  }
  const hidden = fakeGh([], true);
  assert.equal(main(["v2.0.0", "--hide"], hidden), "v2.0.0: already hidden");
  assert.deepEqual(hidden.calls, ["list"]);
});

test("--reserve creates a missing release with its changelog, unless someone else just did", (t) => {
  const cwd = process.cwd();
  process.chdir(tmpDir());
  t.after(() => process.chdir(cwd));
  const gh = fakeGh([], null);
  assert.equal(main(["v2.0.0", "--reserve"], gh), "v2.0.0: created, hidden until it is complete");
  assert.deepEqual(gh.created.slice(2, 8), ["v2.0.0", "--verify-tag", "--prerelease", "--title", "Tiki v2.0.0", "--notes"]);
  assert.match(gh.created.at(-1), /^Tiki v2\.0\.0\n\nSee `CHANGELOG\.md`/);
  write(path.resolve(".tiki/releases/v2.0.0-changelog.md"), "# v2.0.0\n\nNews\n");
  const late = Object.assign(fakeGh([], null), { createFails: true });
  assert.equal(main(["v2.0.0", "--reserve"], late), "v2.0.0: hidden until it is complete");
  assert.match(late.created.at(-1), /^# v2\.0\.0\n\nNews\n\n---\n\n\*\*Downloads/);
  assert.equal(late.calls.at(-1), "edit v2.0.0 --prerelease");
});

test("a release that misses a platform or a signature is neither given a list nor published", () => {
  const gh = fakeGh(complete.filter((n) => !n.startsWith("Tiki_aarch64") && n !== "Tiki_2.0.0_amd64.deb.sig"));
  assert.throws(() => main(["v2.0.0"], gh), /v2\.0\.0 is incomplete, missing: Tiki_2\.0\.0_amd64\.deb\.sig, \*_aarch64\.app\.tar\.gz$/);
  assert.deepEqual(gh.calls, ["view v2.0.0", "download v2.0.0"]);
});

test("--print changes nothing", () => {
  const print = fakeGh(complete);
  assert.equal(JSON.parse(main(["v2.0.0", "--print"], print)).version, "2.0.0");
  assert.deepEqual(print.calls, ["view v2.0.0", "download v2.0.0"]);
});

test("a failing gh stops it with gh's message", (t) => {
  const answers = [
    { status: 0, stdout: JSON.stringify({ assets: [], body: "", isPrerelease: true }) },
    { status: 1, stderr: "no assets match" },
    { status: null, error: new Error("gh not found") },
  ];
  fakeSpawn(t, () => answers.shift());
  assert.throws(() => main(["v2.0.0"]), /gh release download failed: no assets match/);
  assert.throws(() => main(["v2.0.0"]), /gh release view failed: gh not found/);
});

test("the command line explains itself, and prints what it did", () => {
  for (const args of [[], ["v2.0.0", "--what"]]) {
    const r = run(SCRIPT, args);
    assert.equal(r.code, 1);
    assert.match(r.err, /^Usage: /);
  }
  const names = complete.map((name) => ({ name, url: name }));
  const view = JSON.stringify({ assets: names, body: "", isPrerelease: true });
  const faults = { spawn: [{ match: "release view", stdout: view }, { match: "release list", stdout: "[]" }, { match: "release" }], fs: [{ fn: "readFileSync", match: "\\.sig$", returns: "signed" }] };
  const r = run(SCRIPT, ["v2.0.0"], { faults });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^v2\.0\.0: update list written/);
});

test("release.yml: only the job after all builds writes the list and publishes", () => {
  const yml = fs.readFileSync(path.join(ROOT, ".github/workflows/release.yml"), "utf-8").replace(/\r\n/g, "\n");
  const [before, rest] = yml.split("\n  release:\n");
  const [builds, publish] = rest.split("\n  publish:\n");
  const hide = before.split("\n  hide:\n")[1];
  assert.match(before, /\nconcurrency:\n  group: release-\$\{\{ inputs\.tag \|\| github\.ref_name \}\}\n  cancel-in-progress: false\n/);
  assert.match(hide, /write-update-list\.mjs "\$TAG" --reserve/);
  assert.doesNotMatch(hide, /needs:/, "hiding must not wait for the tests");
  assert.match(builds, /needs: \[test, hide\]\n/);
  assert.match(builds, /"\$TAG" --hide[\s\S]*tauri-action/);
  assert.match(builds, /includeUpdaterJson: false/);
  assert.match(builds, /prerelease: true/);
  assert.match(publish, /needs: release\n/);
  assert.match(publish, /concurrency:\n +group: publish-release\n +cancel-in-progress: false\n/);
  assert.match(publish, /write-update-list\.mjs/);
});
