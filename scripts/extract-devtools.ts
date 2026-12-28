/**
 * Extract Chromium's DevTools frontend from the installed Electron into
 * dist/devtools, which electron-vite copies into out/main/assets/devtools. The
 * browser-cdp module serves it to the DevTools split of a browser tab.
 *
 * Runs Electron once (extract-devtools-main.js), without a display on Linux.
 * The files are the same on every platform, so a packaged build for another OS
 * reuses them. Skipped while dist/devtools is from the installed Electron.
 *
 * Usage: tsx scripts/extract-devtools.ts [--force]
 */

import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";

const OUT_DIR = resolve("dist", "devtools");
const STAMP = "electron-version.txt";
const TIMEOUT_MS = 120_000;

const require = createRequire(import.meta.url);
const electron = require("electron") as unknown as string;
const { version } = require("electron/package.json") as { version: string };

/** Static and dynamic imports of a bundled module, by the file they name. */
const IMPORT = /(?:\bfrom|\bimport)\s*\(?\s*["'](\.{1,2}\/[^"'`]+\.js)["']/g;

/** Names source files in type comments, which match {@link IMPORT} but are never loaded. */
const TYPE_IMPORTS = "devtools_compatibility.js";

/** Fail on a module that imports a file which was not extracted. */
function checkImports(dir: string): number {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1))
    .map((name) => name.replaceAll("\\", "/"));
  const known = new Set(files);
  const missing: string[] = [];
  for (const file of files.filter((name) => name.endsWith(".js") && name !== TYPE_IMPORTS)) {
    for (const [, target = ""] of readFileSync(join(dir, file), "utf-8").matchAll(IMPORT)) {
      if (!known.has(posix.join(posix.dirname(file), target))) missing.push(`${file}: ${target}`);
    }
  }
  if (missing.length > 0) {
    throw new Error(`DevTools files are missing:\n${missing.join("\n")}`);
  }
  return files.length;
}

function isCurrent(): boolean {
  const stamp = join(OUT_DIR, STAMP);
  return existsSync(stamp) && readFileSync(stamp, "utf-8") === version;
}

if (process.argv.includes("--force") || !isCurrent()) {
  const temp = mkdtempSync(join(tmpdir(), "ch-devtools-"));
  const staging = `${OUT_DIR}.tmp`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });
  try {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const run = spawnSync(
      electron,
      [
        // CI containers can not set up Chromium's sandbox; only Electron's own files are loaded.
        ...(process.platform === "linux" ? ["--no-sandbox", "--ozone-platform=headless"] : []),
        `--user-data-dir=${temp}`,
        resolve("scripts", "extract-devtools-main.js"),
        staging,
      ],
      { env, stdio: ["ignore", "ignore", "pipe"], encoding: "utf-8", timeout: TIMEOUT_MS }
    );
    if (run.status !== 0) {
      throw new Error(`Electron could not extract DevTools (${run.status}):\n${run.stderr}`);
    }
    const count = checkImports(staging);
    writeFileSync(join(staging, STAMP), version);
    rmSync(OUT_DIR, { recursive: true, force: true });
    renameSync(staging, OUT_DIR);
    console.log(`extract-devtools: ${count} files from Electron ${version}`);
  } finally {
    rmSync(staging, { recursive: true, force: true });
    rmSync(temp, { recursive: true, force: true });
  }
}
