#!/usr/bin/env node
import { readFileSync, writeFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");

// The second argument is another checkout to bump (the tests use a temp one).
const [version, root = repoRoot] = process.argv.slice(2);
if (!version) {
  console.error("Usage: pnpm version-bump <version> [repo root]");
  console.error("Example: pnpm version-bump 0.2.5");
  process.exit(1);
}

// Strip leading 'v' if present
const cleanVersion = version.replace(/^v/, "");

const files = [
  {
    path: resolve(root, "package.json"),
    update(content) {
      const json = JSON.parse(content);
      json.version = cleanVersion;
      return JSON.stringify(json, null, 2) + "\n";
    },
  },
  {
    path: resolve(root, "apps/desktop/src-tauri/tauri.conf.json"),
    update(content) {
      const json = JSON.parse(content);
      json.version = cleanVersion;
      return JSON.stringify(json, null, 2) + "\n";
    },
  },
  {
    path: resolve(root, "apps/desktop/src-tauri/Cargo.toml"),
    update(content) {
      return content.replace(
        /^version = ".*"/m,
        `version = "${cleanVersion}"`
      );
    },
  },
  {
    path: resolve(root, "packages/framework/.claude-plugin/plugin.json"),
    update(content) {
      const json = JSON.parse(content);
      json.version = cleanVersion;
      return JSON.stringify(json, null, 2) + "\n";
    },
  },
  {
    // Plain-text file whose entire contents are the version string, with no
    // trailing newline (#229). Unlike the others there is nothing to parse —
    // rewrite it wholesale and preserve the no-newline format to avoid a
    // spurious diff.
    path: resolve(root, ".tiki/.framework-version"),
    update() {
      return cleanVersion;
    },
  },
];

for (const file of files) {
  try {
    const content = readFileSync(file.path, "utf-8");
    const updated = file.update(content);
    writeFileSync(file.path, updated);
    console.log(`Updated: ${file.path}`);
  } catch (err) {
    console.error(`Failed to update ${file.path}: ${err.message}`);
    process.exitCode = 1;
  }
}

if (process.exitCode) console.error(`\nVersion NOT fully bumped to ${cleanVersion}: see the failures above`);
else console.log(`\nVersion bumped to ${cleanVersion}`);
