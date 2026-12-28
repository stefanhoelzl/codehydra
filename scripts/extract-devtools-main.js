/**
 * Electron main script of scripts/extract-devtools.ts: writes Electron's own
 * DevTools frontend to the directory given as the last argument.
 *
 * The files are compiled into Electron and only a `devtools://` page can read
 * them, so a hidden window on one fetches each. Their names are compiled in
 * too, as plain strings: every string of the binary that looks like a file
 * name is tried, and those the frontend does not have fail.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { app, BrowserWindow } from "electron";

const ORIGIN = "devtools://devtools/bundled/";
/** The page the browser tab's split loads. */
const ENTRY = "devtools_app.html";
/** The end of a NUL-terminated file name; {@link fileNames} walks back to its start. */
const NAME_END = /\.(?:js|css|svg|json|html|png|avif|wasm)\0/g;
const NAME_CHAR = /[A-Za-z0-9_./-]/;
const MAX_NAME = 200;
const BATCH = 200;

const outDir = process.argv.at(-1);

function binary() {
  if (process.platform !== "darwin") return process.execPath;
  const framework = "Electron Framework";
  return join(dirname(process.execPath), "..", "Frameworks", `${framework}.framework`, framework);
}

/** Every string of the binary that looks like a relative file name. */
function fileNames(text) {
  const names = new Set();
  for (const match of text.matchAll(NAME_END)) {
    let start = match.index;
    const limit = Math.max(0, start - MAX_NAME);
    while (start > limit && NAME_CHAR.test(text[start - 1])) start--;
    const name = text.slice(start, match.index + match[0].length - 1);
    if (/^[A-Za-z0-9_]/.test(name) && !name.includes("..")) names.add(name);
  }
  return [...names];
}

/** Runs in the devtools:// page: the files that exist, base64-encoded. */
async function fetchAll(origin, names) {
  const read = async (name) => {
    const response = await fetch(origin + name).catch(() => null);
    if (response === null || !response.ok) return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    let text = "";
    for (let i = 0; i < bytes.length; i += 32768) {
      text += String.fromCharCode(...bytes.subarray(i, i + 32768));
    }
    return [name, btoa(text)];
  };
  return (await Promise.all(names.map(read))).filter((file) => file !== null);
}

async function extract() {
  const names = fileNames(readFileSync(binary(), "latin1"));
  const window = new BrowserWindow({ show: false });
  await window.loadURL(ORIGIN + ENTRY);
  const written = new Set();
  for (let i = 0; i < names.length; i += BATCH) {
    const batch = JSON.stringify(names.slice(i, i + BATCH));
    const files = await window.webContents.executeJavaScript(
      `(${fetchAll.toString()})(${JSON.stringify(ORIGIN)}, ${batch})`
    );
    for (const [name, data] of files) {
      const path = join(outDir, ...name.split("/"));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, Buffer.from(data, "base64"));
      written.add(name);
    }
  }
  if (!written.has(ENTRY)) throw new Error(`${ENTRY} is not among the ${written.size} files`);
}

app.on("window-all-closed", () => {});
app
  .whenReady()
  .then(extract)
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    }
  );
