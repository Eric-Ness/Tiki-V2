#!/usr/bin/env node
// Writes latest.json, the list the desktop app reads to find an update, and
// then publishes the release. Runs once in release.yml, after every platform
// build: when the builds each added their own entry, one could overwrite
// another's (v1.1.5 came out without Apple Silicon).
//
// Usage: node scripts/write-update-list.mjs <tag> [--print | --reserve | --hide]
//   --print    show the list; upload and publish nothing
//   --reserve  before the tests: make the release a pre-release, which the app
//              does not offer; creates it when it does not exist yet, and leaves
//              a complete one public
//   --hide     before a build replaces files: the same, also for a complete one
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compareVersions } from "../packages/framework/scripts/update-framework.mjs";

/** How each platform's update file ends, and the entries that point to it. */
const FILES = [
  ["_amd64.AppImage", ["linux-x86_64", "linux-x86_64-appimage"]],
  ["_amd64.deb", ["linux-x86_64-deb"]],
  [".x86_64.rpm", ["linux-x86_64-rpm"]],
  ["_x64_en-US.msi", ["windows-x86_64", "windows-x86_64-msi"]],
  ["_x64-setup.exe", ["windows-x86_64-nsis"]],
  ["_x64.app.tar.gz", ["darwin-x86_64", "darwin-x86_64-app"]],
  ["_aarch64.app.tar.gz", ["darwin-aarch64", "darwin-aarch64-app"]],
];

/** The list for a release. Throws when a platform's file or signature is missing. */
export function updateList({ tag, notes, date, assets, readSignature }) {
  const missing = [];
  const platforms = {};
  for (const [ending, entries] of FILES) {
    const file = assets.find((a) => a.name.endsWith(ending));
    if (!file || !assets.some((a) => a.name === `${file.name}.sig`)) {
      missing.push(file ? `${file.name}.sig` : `*${ending}`);
      continue;
    }
    const entry = { signature: readSignature(`${file.name}.sig`), url: file.url };
    for (const name of entries) platforms[name] = entry;
  }
  if (missing.length) throw new Error(`${tag} is incomplete, missing: ${missing.join(", ")}`);
  return { version: tag.replace(/^v/, ""), notes, pub_date: date.toISOString(), platforms };
}

function runGh(args) {
  const r = spawnSync("gh", args, { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(" ")} failed: ${r.error?.message ?? r.stderr}`);
  return r.stdout;
}

const listReleases = (gh) => JSON.parse(gh(["release", "list", "--limit", "100", "--json", "tagName,isLatest,isPrerelease"]));

/** The changelog that /tiki:release wrote, or a pointer to the general one. */
function releaseNotes(tag) {
  const file = `.tiki/releases/${tag}-changelog.md`;
  const notes = existsSync(file) ? `${readFileSync(file, "utf-8").trimEnd()}\n\n---` : `Tiki ${tag}\n\nSee \`CHANGELOG.md\` for a summary.`;
  return `${notes}\n\n**Downloads:** see the assets below for platform-specific installers.\n`;
}

function hide(tag, keepComplete, gh) {
  const release = listReleases(gh).find((r) => r.tagName === tag);
  if (release?.isPrerelease) return `${tag}: already hidden`;
  if (!release) {
    try {
      gh(["release", "create", tag, "--verify-tag", "--prerelease", "--title", `Tiki ${tag}`, "--notes", releaseNotes(tag)]);
      return `${tag}: created, hidden until it is complete`;
    } catch {
      // /tiki:release was faster: hide that one. Any other problem fails here too.
    }
  }
  const { assets } = JSON.parse(gh(["release", "view", tag, "--json", "assets"]));
  if (keepComplete && assets.some((a) => a.name === "latest.json")) return `${tag}: complete, left public`;
  gh(["release", "edit", tag, "--prerelease"]);
  return `${tag}: hidden until it is complete`;
}

export function main([tag, option], gh = runGh) {
  if (!tag || ![undefined, "--print", "--reserve", "--hide"].includes(option)) {
    throw new Error("Usage: node scripts/write-update-list.mjs <tag> [--print | --reserve | --hide]");
  }
  if (option === "--hide" || option === "--reserve") return hide(tag, option === "--reserve", gh);
  const release = JSON.parse(gh(["release", "view", tag, "--json", "assets,body"]));
  const dir = mkdtempSync(join(tmpdir(), "tiki-update-list-"));
  try {
    gh(["release", "download", tag, "--pattern", "*.sig", "--dir", dir]);
    const readSignature = (name) => readFileSync(join(dir, name), "utf-8");
    const list = updateList({ tag, notes: release.body, date: new Date(), assets: release.assets, readSignature });
    const json = JSON.stringify(list, null, 2);
    if (option) return json;
    writeFileSync(join(dir, "latest.json"), json);
    gh(["release", "upload", tag, join(dir, "latest.json"), "--clobber"]);
    // A tag such as v2.0.0-beta.1 stays a pre-release.
    if (/^v?\d+\.\d+\.\d+$/.test(tag)) {
      // A late retry of an older release must not take "latest" from a newer one.
      const latest = listReleases(gh).find((r) => r.isLatest);
      const newest = !latest || compareVersions(tag, latest.tagName) >= 0;
      gh(["release", "edit", tag, "--prerelease=false", `--latest=${newest}`]);
    }
    return `${tag}: update list written for ${Object.keys(list.platforms).join(", ")}`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(main(process.argv.slice(2)));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
