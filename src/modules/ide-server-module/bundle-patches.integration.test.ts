// @vitest-environment node
/**
 * Tests for the bundle patches: the generic text-patch engine, the entries it
 * carries, and the registry that runs them.
 *
 * The fixtures are the real minified expressions from the VSCodium reh-web
 * bundle (1.143.17232) — a patch has to survive the shape it actually ships in,
 * not a tidied-up stand-in.
 */

import { runInNewContext } from "node:vm";

import { describe, it, expect } from "vitest";

import {
  createFileSystemMock,
  file,
  type MockFileSystemBoundary,
} from "../../boundaries/platform/filesystem.state-mock";
import { createMockLogger, type MockLogger } from "../../boundaries/platform/logging";
import type { SupportedPlatform } from "../../boundaries/platform/platform-info";
import { applyBundlePatches, applyTextPatch, type TextPatch } from "./bundle-patches";
import { testPath } from "../../shared/test-fixtures";

const WRAPPER = testPath("/bundle/node_modules/@parcel/watcher/wrapper.js").toNative();
const WORKBENCH = testPath("/bundle/out/vs/code/browser/workbench/workbench.js").toNative();

/** The clipboard-addon wiring exactly as the shipped bundle minifies it. */
const REAL_WIRING =
  'this._xtermAddonLoader.importAddon("clipboard").then(k=>{this._store.isDisposed||(this._clipboardAddon=this._instantiationService.createInstance(k,void 0,' +
  '{async readText(_){return g.readText(_==="p"?"selection":"clipboard")},' +
  'async writeText(_,R){return g.writeText(R,_==="p"?"selection":"clipboard")}}),' +
  "this.raw.loadAddon(this._clipboardAddon))}),";

/** The workbench bootstrap's secretStorageProvider wiring, as shipped. */
const REAL_SECRET_WIRING =
  'let s=gt.document.getElementById("vscode-workbench-web-configuration"),' +
  'o=s?s.getAttribute("data-settings"):void 0;' +
  'if(!s||!o)throw new Error("Missing web configuration element");' +
  'let e=JSON.parse(o),t=NTs("vscode-secret-key-path"),' +
  "i=t&&M0i.supported()?new M0i(t):new LWo;AWo(gt.document.body,{...e," +
  "workspaceProvider:OWo.create(e),urlCallbackProvider:new NWo(e.callbackRoute)," +
  "secretStorageProvider:e.remoteAuthority&&!t?void 0:new PWo(i)})})();";

/** The tail of `TerminalInstance._createXterm`, as shipped. */
const REAL_CREATE_XTERM_TAIL =
  "this._pathService.userHome().then(a=>{this._userHome=a.fsPath}),this._isVisible&&this._open(),i}" +
  "_refreshShellIntegrationInfoStatus(e){";

/** The remote terminal backend's contribution and, further down, its registration, as shipped. */
const REAL_TERMINAL_BACKEND =
  'var pNe=class{static{this.ID="remoteTerminalBackend"}constructor(o,e,t){let i=e.getConnection();}};' +
  "pNe=I([m(0,W),m(1,sn),m(2,kb)],pNe);" +
  "ke(Lve,pet,1);vt(yNe.ID,yNe,ft.BlockStartup);vt(pNe.ID,pNe,ft.AfterRestored);jtn();vt(TNe.ID,TNe,ft.AfterRestored);";

/** The license header `workbench.js` opens with, as shipped. */
const REAL_WORKBENCH_HEADER =
  "/*!--------------------------------------------------------\n" +
  " * Copyright (C) Microsoft Corporation. All rights reserved.\n" +
  " *--------------------------------------------------------*/";

/** The workbench as shipped, carrying every one of its patch targets. */
const REAL_WORKBENCH =
  REAL_WORKBENCH_HEADER +
  REAL_WIRING +
  REAL_SECRET_WIRING +
  REAL_CREATE_XTERM_TAIL +
  REAL_TERMINAL_BACKEND;

/** The normalizeOptions loop the watcher patch anchors on, as shipped. */
const REAL_WRAPPER_LOOP =
  "  if (Array.isArray(ignore)) {\n" +
  "    opts = { ...rest };\n" +
  "\n" +
  "    for (const value of ignore) {\n" +
  "      if (isGlob(value)) {\n";

const SIMPLE_BROWSER = testPath("/bundle/extensions/simple-browser/media/index.js").toNative();

/** Simple Browser's navigate function, as shipped. */
const REAL_NAVIGATE =
  "function e(t){try{let n=new URL(t),l=new URLSearchParams(location.search);" +
  'n.searchParams.append("id",l.get("id")),n.searchParams.append("vscodeBrowserReqId",Date.now().toString()),' +
  "a.src=n.toString()}catch{a.src=t}i.setState({url:t})}";

/** A bundle carrying every patch target. */
function bundle(workbench: string = REAL_WORKBENCH): MockFileSystemBoundary {
  const fsLayer = createFileSystemMock();
  fsLayer.$.setEntry(WRAPPER, file(REAL_WRAPPER_LOOP));
  fsLayer.$.setEntry(WORKBENCH, file(workbench));
  fsLayer.$.setEntry(SIMPLE_BROWSER, file(REAL_NAVIGATE));
  return fsLayer;
}

/**
 * Deps for a packaged run — a failing patch is logged, never thrown. Tests of the
 * dev-mode escalation pass `isPackaged: false` explicitly.
 */
function deps(
  fsLayer: MockFileSystemBoundary,
  platform: SupportedPlatform = "linux",
  logger: MockLogger = createMockLogger()
) {
  return { fileSystemLayer: fsLayer, logger, platform, isPackaged: true };
}

// =============================================================================
// The OSC 52 clipboard patch, through the registry
// =============================================================================

describe("OSC 52 clipboard patch", () => {
  it("drops the clipboard type from the write path so it reaches navigator.clipboard", async () => {
    const fsLayer = bundle();

    await applyBundlePatches(deps(fsLayer), testPath("/bundle").toNative());

    expect(fsLayer).toHaveFileContaining(
      WORKBENCH,
      'async writeText(_,R){return g.writeText(R,_==="p"?"selection":void 0)}'
    );
  });

  it("leaves the read path alone (OSC 52 reads must not reach the real clipboard)", async () => {
    const fsLayer = bundle();

    await applyBundlePatches(deps(fsLayer), testPath("/bundle").toNative());

    expect(fsLayer).toHaveFileContaining(
      WORKBENCH,
      'async readText(_){return g.readText(_==="p"?"selection":"clipboard")}'
    );
  });

  it("preserves the primary-selection branch", async () => {
    const fsLayer = bundle();

    await applyBundlePatches(deps(fsLayer), testPath("/bundle").toNative());

    expect(fsLayer).toHaveFileContaining(WORKBENCH, '?"selection":void 0');
  });

  it("matches regardless of the minifier's identifiers", async () => {
    const fsLayer = bundle(
      'async writeText($a,$b){return Z.writeText($b,$a==="p"?"selection":"clipboard")}'
    );

    await applyBundlePatches(deps(fsLayer), testPath("/bundle").toNative());

    expect(fsLayer).toHaveFile(
      WORKBENCH,
      'async writeText($a,$b){return Z.writeText($b,$a==="p"?"selection":void 0)}'
    );
  });

  it("applies on every platform", async () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const fsLayer = bundle();

      await applyBundlePatches(deps(fsLayer, platform), testPath("/bundle").toNative());

      expect(fsLayer).toHaveFileContaining(WORKBENCH, '?"selection":void 0');
    }
  });
});

// =============================================================================
// The secret-storage persistence patch, through the registry
// =============================================================================

describe("secret storage persistence patch", () => {
  it("installs the storage provider unconditionally, so secrets survive a reload", async () => {
    const fsLayer = bundle();

    await applyBundlePatches(deps(fsLayer), testPath("/bundle").toNative());

    // Without this, the provider is `void 0` under reh-web (which always sets a
    // remoteAuthority) and every secret lives only in the iframe's heap.
    expect(fsLayer).toHaveFileContaining(WORKBENCH, "secretStorageProvider:new PWo(i)");
    expect(fsLayer).not.toHaveFileContaining(WORKBENCH, "?void 0:new PWo(i)");
  });

  it("keeps the crypto the bootstrap already built", async () => {
    const fsLayer = bundle();

    await applyBundlePatches(deps(fsLayer), testPath("/bundle").toNative());

    // `i` is the cookie-less bootstrap's transparent crypto — secrets persist as
    // plaintext in localStorage, shared across every same-origin workspace.
    expect(fsLayer).toHaveFileContaining(WORKBENCH, "i=t&&M0i.supported()?new M0i(t):new LWo;");
  });

  it("matches regardless of the minifier's identifiers", async () => {
    const fsLayer = bundle("secretStorageProvider:$c.remoteAuthority&&!$k?void 0:new $P($x)})");

    await applyBundlePatches(deps(fsLayer), testPath("/bundle").toNative());

    expect(fsLayer).toHaveFile(WORKBENCH, "secretStorageProvider:new $P($x)})");
  });

  it("applies on every platform", async () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const fsLayer = bundle();

      await applyBundlePatches(deps(fsLayer, platform), testPath("/bundle").toNative());

      expect(fsLayer).toHaveFileContaining(WORKBENCH, "secretStorageProvider:new PWo(i)");
    }
  });
});

// =============================================================================
// The terminal-open-detached patch, through the registry
// =============================================================================

describe("terminal open-detached patch", () => {
  it("opens xterm after the import only into a container still in the DOM", async () => {
    const fsLayer = bundle();

    await applyBundlePatches(deps(fsLayer), testPath("/bundle").toNative());

    // Unpatched, a terminal hidden while xterm.js loads throws from _open() and
    // rejects its ready promise, so every later terminal focus fails.
    expect(fsLayer).toHaveFileContaining(
      WORKBENCH,
      "{this._userHome=a.fsPath}),this._isVisible&&this._container?.isConnected&&this._open(),i}"
    );
  });

  it("matches regardless of the minifier's identifiers", async () => {
    const fsLayer = bundle("{this._userHome=$u.fsPath}),this._isVisible&&this._open(),$x}");

    await applyBundlePatches(deps(fsLayer), testPath("/bundle").toNative());

    expect(fsLayer).toHaveFile(
      WORKBENCH,
      "{this._userHome=$u.fsPath}),this._isVisible&&this._container?.isConnected&&this._open(),$x}"
    );
  });

  it("applies on every platform", async () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const fsLayer = bundle();

      await applyBundlePatches(deps(fsLayer, platform), testPath("/bundle").toNative());

      expect(fsLayer).toHaveFileContaining(WORKBENCH, "this._container?.isConnected&&this._open()");
    }
  });
});

// =============================================================================
// The terminal-backend-early patch, through the registry
// =============================================================================

describe("terminal backend early patch", () => {
  it("registers the terminal backend during startup, and moves no other contribution", async () => {
    const fsLayer = bundle();

    await applyBundlePatches(deps(fsLayer), testPath("/bundle").toNative());

    // Left in phase 3, a hidden workspace's terminal waits on throttled idle
    // callbacks, and its agent starts tens of seconds late.
    expect(fsLayer).toHaveFileContaining(
      WORKBENCH,
      "vt(yNe.ID,yNe,ft.BlockStartup);vt(pNe.ID,pNe,2);jtn();vt(TNe.ID,TNe,ft.AfterRestored);"
    );
  });

  it("matches a build whose minifier inlined the phase, whatever its identifiers", async () => {
    const fsLayer = bundle(
      '$a=class{static{this.ID="remoteTerminalBackend"}};$r(b$a.ID,b$a,3),$r($a.ID,$a,3)'
    );

    await applyBundlePatches(deps(fsLayer), testPath("/bundle").toNative());

    expect(fsLayer).toHaveFile(
      WORKBENCH,
      '$a=class{static{this.ID="remoteTerminalBackend"}};$r(b$a.ID,b$a,3),$r($a.ID,$a,2)'
    );
  });

  it("applies on every platform", async () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const fsLayer = bundle();

      await applyBundlePatches(deps(fsLayer, platform), testPath("/bundle").toNative());

      expect(fsLayer).toHaveFileContaining(WORKBENCH, "vt(pNe.ID,pNe,2)");
    }
  });
});

// =============================================================================
// The focus gate, through the registry
// =============================================================================

/** The first workbench statement after the header, as shipped. */
const REAL_FIRST_STATEMENT =
  "\nvar OXn=Object.defineProperty;var FXn=Object.getOwnPropertyDescriptor;";

/** The gate exactly as the previous version prepended it (a frozen copy). */
const FOCUS_GATE_SCRIPT_V1 =
  ";(function(){" +
  "if(window.parent===window||window.parent!==window.top||window.__chFocusGate)return;" +
  "window.__chFocusGate=true;" +
  "var allowed=false,wanted=null,focusedSince=false;" +
  "var elementFocus=HTMLElement.prototype.focus,windowFocus=window.focus;" +
  "function permitted(){return allowed||document.hasFocus()}" +
  "HTMLElement.prototype.focus=function(){" +
  "if(permitted())return elementFocus.apply(this,arguments);" +
  "wanted=this;focusedSince=false};" +
  "window.focus=function(){if(permitted())return windowFocus.apply(window,arguments)};" +
  "document.addEventListener('focusin',function(){focusedSince=true},true);" +
  "window.addEventListener('focus',function(){" +
  "var w=wanted;wanted=null;" +
  "if(w&&!focusedSince&&w.isConnected)try{elementFocus.call(w)}catch(e){}});" +
  "window.addEventListener('message',function(e){" +
  "if(e.source===window.parent&&e.data&&typeof e.data.__chFocusAllowed==='boolean')allowed=e.data.__chFocusAllowed});" +
  "try{window.parent.postMessage({__chFocusPolicyRequest:true},'*')}catch(e){}" +
  "})();";

/** A stand-in for the workspace frame the gate runs in. */
interface GateFrame {
  /** Elements the native focus moved to, in order. */
  readonly focused: string[];
  /** Native `window.focus()` calls that went through. */
  windowFocused: number;
  /** What `document.hasFocus()` answers. */
  hasFocus: boolean;
  /** Messages the frame posted to the host. */
  readonly posted: unknown[];
  /** An element of the frame; `.focus()` on it goes through the gate. */
  element(name: string): { focus(): void; isConnected: boolean };
  /** The workbench calling `window.focus()`. */
  windowFocus(): void;
  /** A message posted by the host (the UI page). */
  fromHost(data: unknown): void;
  /** The host focusing the frame (`iframe.contentWindow.focus()`). */
  gainFocus(): void;
  /** Something in the frame received focus. */
  focusIn(): void;
}

/**
 * Run the gate exactly as the patch writes it into the bundle, against a fake
 * frame: a window whose parent is the UI page (also `top`), a document, and an
 * HTMLElement whose native `focus` records what it focused.
 */
async function gateFrame(options: { embedded?: boolean } = {}): Promise<GateFrame> {
  const fsLayer = bundle(REAL_WORKBENCH_HEADER + REAL_FIRST_STATEMENT);
  await applyBundlePatches(deps(fsLayer), testPath("/bundle").toNative());
  const patched = await fsLayer.readFile(WORKBENCH);
  const script = patched.slice(REAL_WORKBENCH_HEADER.length, patched.indexOf(REAL_FIRST_STATEMENT));

  const listeners = new Map<string, ((event: unknown) => void)[]>();
  const on = (type: string, listener: (event: unknown) => void): void => {
    listeners.set(type, [...(listeners.get(type) ?? []), listener]);
  };
  const emit = (type: string, event: unknown = {}): void => {
    for (const listener of listeners.get(type) ?? []) listener(event);
  };

  const focused: string[] = [];
  class HTMLElementStub {
    isConnected = true;
    constructor(readonly name: string) {}
    focus(): void {
      focused.push(this.name);
      emit("focusin");
    }
  }

  const posted: unknown[] = [];
  const parent = { postMessage: (data: unknown) => posted.push(data) };
  const state = { windowFocused: 0, hasFocus: false };
  const win: Record<string, unknown> = {
    addEventListener: on,
    focus: () => {
      state.windowFocused += 1;
    },
  };
  win.parent = options.embedded === false ? win : parent;
  win.top = options.embedded === false ? win : parent;
  const document = { addEventListener: on, hasFocus: () => state.hasFocus };

  runInNewContext(script, { window: win, document, HTMLElement: HTMLElementStub });

  return {
    focused,
    get windowFocused() {
      return state.windowFocused;
    },
    get hasFocus() {
      return state.hasFocus;
    },
    set hasFocus(value: boolean) {
      state.hasFocus = value;
    },
    posted,
    element: (name) => new HTMLElementStub(name),
    windowFocus: () => (win.focus as () => void)(),
    fromHost: (data) => emit("message", { source: parent, data }),
    gainFocus: () => {
      state.hasFocus = true;
      emit("focus");
    },
    focusIn: () => emit("focusin"),
  } as GateFrame;
}

describe("focus gate patch", () => {
  it("prepends the gate right after the license header, ahead of every workbench statement", async () => {
    const fsLayer = bundle(REAL_WORKBENCH_HEADER + REAL_FIRST_STATEMENT);

    await applyBundlePatches(deps(fsLayer), testPath("/bundle").toNative());

    const patched = await fsLayer.readFile(WORKBENCH);
    expect(patched.startsWith(REAL_WORKBENCH_HEADER + ";(function(){")).toBe(true);
    expect(patched.endsWith("})();" + REAL_FIRST_STATEMENT)).toBe(true);
  });

  it("is applied once, however often the app starts", async () => {
    const fsLayer = bundle(REAL_WORKBENCH_HEADER + REAL_FIRST_STATEMENT);

    await applyBundlePatches(deps(fsLayer), testPath("/bundle").toNative());
    const once = await fsLayer.readFile(WORKBENCH);
    await applyBundlePatches(deps(fsLayer), testPath("/bundle").toNative());

    expect(await fsLayer.readFile(WORKBENCH)).toBe(once);
  });

  it("asks the host for nothing as it loads", async () => {
    const frame = await gateFrame();

    expect(frame.posted).toEqual([]);
  });

  it("refuses a focus call from a frame that does not hold focus", async () => {
    const frame = await gateFrame();

    frame.element("editor").focus();
    frame.windowFocus();

    // The workbench focusing itself at startup, behind a dialog: nothing moves.
    expect(frame.focused).toEqual([]);
    expect(frame.windowFocused).toBe(0);
  });

  it("asks the host for focus instead, which decides on the spot", async () => {
    const frame = await gateFrame();

    frame.element("editor").focus();
    frame.windowFocus();

    expect(frame.posted).toEqual([{ __chFocusRequest: true }, { __chFocusRequest: true }]);
  });

  it("ignores a pushed policy: the frame never decides on stale news", async () => {
    // A frame starting up is too busy to see the host's "a dialog opened" in
    // time; acting on an earlier "you may" took the caret from the dialog
    // (dialog-focus.e2e.ts on macOS).
    const frame = await gateFrame();

    frame.fromHost({ __chFocusAllowed: true });
    frame.element("editor").focus();

    expect(frame.focused).toEqual([]);
  });

  it("lets a frame that holds focus move it within itself", async () => {
    const frame = await gateFrame();
    frame.hasFocus = true;

    frame.element("terminal").focus();

    expect(frame.focused).toEqual(["terminal"]);
    expect(frame.posted).toEqual([]);
  });

  it("replays a refused focus when the host gives the frame focus", async () => {
    const frame = await gateFrame();
    frame.element("editor").focus();

    frame.gainFocus();

    // The workspace that started behind a dialog still lands on its editor.
    expect(frame.focused).toEqual(["editor"]);
  });

  it("does not replay over something focused in the frame since", async () => {
    const frame = await gateFrame();
    frame.element("editor").focus();
    frame.focusIn();

    frame.gainFocus();

    expect(frame.focused).toEqual([]);
  });

  it("replaces the earlier gate in a bundle an earlier version patched", async () => {
    // That gate kept a policy the host pushed; left in place, the flake stays.
    const fsLayer = bundle(REAL_WORKBENCH_HEADER + FOCUS_GATE_SCRIPT_V1 + REAL_FIRST_STATEMENT);

    const rewrote = await applyBundlePatches(deps(fsLayer), testPath("/bundle").toNative());

    const patched = await fsLayer.readFile(WORKBENCH);
    expect(rewrote).toBe(true);
    expect(patched).not.toContain("__chFocusAllowed");
    expect(patched).toContain("__chFocusRequest");
    expect(patched.startsWith(REAL_WORKBENCH_HEADER + ";(function(){")).toBe(true);
    expect(patched.endsWith("})();" + REAL_FIRST_STATEMENT)).toBe(true);
    expect(patched.split("window.__chFocusGate=true").length).toBe(2);
  });

  it("stays out of the way when the workbench is not a CodeHydra workspace frame", async () => {
    const frame = await gateFrame({ embedded: false });

    frame.element("editor").focus();

    expect(frame.focused).toEqual(["editor"]);
    expect(frame.posted).toEqual([]);
  });

  it("applies on every platform", async () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const fsLayer = bundle();

      await applyBundlePatches(deps(fsLayer, platform), testPath("/bundle").toNative());

      expect(fsLayer).toHaveFileContaining(WORKBENCH, "window.__chFocusGate=true");
    }
  });
});

// =============================================================================
// The Simple Browser local-files patch, through the registry
// =============================================================================

describe("Simple Browser local-files patch", () => {
  /**
   * Run the patched navigate function against a stub iframe and return the
   * `src` it set and the state it saved.
   */
  async function navigate(url: string): Promise<{ src: string; state: unknown }> {
    const fsLayer = bundle();
    await applyBundlePatches(deps(fsLayer), testPath("/bundle").toNative());
    const source = await fsLayer.readFile(SIMPLE_BROWSER);

    const frame = { src: "" };
    let state: unknown;
    const vscode = { setState: (value: unknown) => (state = value) };
    const location = { search: "?id=webview-1" };
    // Stand-ins for what the shipped function reads: the iframe, the webview API, location.
    const run = new Function("a", "i", "location", "url", `${source};e(url);`) as (
      a: typeof frame,
      i: typeof vscode,
      l: typeof location,
      url: string
    ) => void;
    run(frame, vscode, location, url);
    return { src: frame.src, state };
  }

  it("points the iframe at the local-file host, keeping the path", async () => {
    const { src } = await navigate("file:///home/u/report/index.html#top");

    const url = new URL(src);
    expect(url.origin).toBe("https://file.codehydra.invalid");
    expect(url.pathname).toBe("/home/u/report/index.html");
    expect(url.hash).toBe("#top");
  });

  it("keeps the drive of a Windows path in the URL path", async () => {
    const { src } = await navigate("file:///C:/Users/u/r%20x.html");

    expect(new URL(src).pathname).toBe("/C:/Users/u/r%20x.html");
  });

  it("saves the original file:// URL, so reload and restore rewrite it again", async () => {
    const { state } = await navigate("file:///tmp/a.html");

    expect(state).toEqual({ url: "file:///tmp/a.html" });
  });

  it("leaves web URLs and file URLs with a host alone", async () => {
    expect(new URL((await navigate("https://example.com/x")).src).host).toBe("example.com");
    expect((await navigate("file://server/share/a.html")).src).toMatch(/^file:\/\/server\//);
  });

  it("matches regardless of the minifier's identifiers", async () => {
    const fsLayer = bundle();
    fsLayer.$.setEntry(
      SIMPLE_BROWSER,
      file("let $u=new URL($t),$p=new URLSearchParams(location.search);")
    );

    await applyBundlePatches(deps(fsLayer), testPath("/bundle").toNative());

    expect(fsLayer).toHaveFileContaining(SIMPLE_BROWSER, "(new URL($t)),$p=new URLSearchParams");
  });
});

// =============================================================================
// The text-patch engine
// =============================================================================

describe("applyTextPatch", () => {
  /** A patch with the same shape as a real one, over a file we fully control. */
  const GREETING: TextPatch = {
    id: "greeting",
    file: "out/app.js",
    find: /const (\w+)="hello"/g,
    replace: (name) => `const ${name}="goodbye"`,
    applied: /const (\w+)="goodbye"/,
    whenMissing: "the greeting stays wrong",
  };

  function seed(content: string): MockFileSystemBoundary {
    const fsLayer = createFileSystemMock();
    fsLayer.$.setEntry(testPath("/bundle/out/app.js").toNative(), file(content));
    return fsLayer;
  }

  function patchDeps(fsLayer: MockFileSystemBoundary, logger: MockLogger = createMockLogger()) {
    return { fileSystemLayer: fsLayer, logger };
  }

  it("rewrites every occurrence and reports applied", async () => {
    const fsLayer = seed('const a="hello";const b="hello";');

    expect(await applyTextPatch(patchDeps(fsLayer), testPath("/bundle").toNative(), GREETING)).toBe(
      "applied"
    );

    expect(fsLayer).toHaveFile(
      testPath("/bundle/out/app.js").toNative(),
      'const a="goodbye";const b="goodbye";'
    );
  });

  it("is idempotent: a second pass detects the patched form and rewrites nothing", async () => {
    const fsLayer = seed('const a="hello";');

    expect(await applyTextPatch(patchDeps(fsLayer), testPath("/bundle").toNative(), GREETING)).toBe(
      "applied"
    );
    const patched = await fsLayer.readFile(testPath("/bundle/out/app.js").toNative());

    expect(await applyTextPatch(patchDeps(fsLayer), testPath("/bundle").toNative(), GREETING)).toBe(
      "already-applied"
    );
    expect(await fsLayer.readFile(testPath("/bundle/out/app.js").toNative())).toBe(patched);
  });

  it("errors with the consequence and leaves the file untouched when neither shape is found", async () => {
    // Neither the original nor the patched shape: our anchor has drifted from
    // upstream, which is a bug in the patch — an error, not a warning.
    const source = 'const a="bonjour";';
    const fsLayer = seed(source);
    const logger = createMockLogger();

    expect(
      await applyTextPatch(patchDeps(fsLayer, logger), testPath("/bundle").toNative(), GREETING)
    ).toBe("not-found");

    expect(fsLayer).toHaveFile(testPath("/bundle/out/app.js").toNative(), source);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("the greeting stays wrong"),
      expect.anything()
    );
  });

  it("does not error when the patch is merely already applied", async () => {
    const fsLayer = seed('const a="goodbye";');
    const logger = createMockLogger();

    expect(
      await applyTextPatch(patchDeps(fsLayer, logger), testPath("/bundle").toNative(), GREETING)
    ).toBe("already-applied");

    expect(logger.error).not.toHaveBeenCalled();
  });

  it("errors and reports not-found when the target file is unreadable", async () => {
    const fsLayer = createFileSystemMock();
    const logger = createMockLogger();

    expect(
      await applyTextPatch(patchDeps(fsLayer, logger), testPath("/bundle").toNative(), GREETING)
    ).toBe("not-found");

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("unreadable"),
      expect.anything()
    );
  });

  it("stages the rewrite in a temp file and renames it into place", async () => {
    const fsLayer = seed('const a="hello";');

    await applyTextPatch(patchDeps(fsLayer), testPath("/bundle").toNative(), GREETING);

    // The rename consumed the staging file — a crash mid-write can never leave a
    // truncated bundle file behind.
    await expect(
      fsLayer.readFile(testPath("/bundle/out/app.js.ch-tmp").toNative())
    ).rejects.toThrow();
    expect(fsLayer).toHaveFile(testPath("/bundle/out/app.js").toNative(), 'const a="goodbye";');
  });
});

// =============================================================================
// The registry
// =============================================================================

describe("applyBundlePatches", () => {
  it("normalizes the watcher's ignore separators on Windows only", async () => {
    const windows = bundle();
    await applyBundlePatches(deps(windows, "win32"), testPath("/bundle").toNative());
    // The loop now normalizes each entry before picomatch/path.resolve sees it.
    expect(windows).toHaveFileContaining(WRAPPER, "const chRawValue of ignore");
    expect(windows).toHaveFileContaining(WRAPPER, 'chRawValue.replace(/\\\\/g, "/")');

    // On POSIX a backslash is a legal filename character and picomatch's escape
    // character, so rewriting it there could change what a glob means.
    const linux = bundle();
    await applyBundlePatches(deps(linux, "linux"), testPath("/bundle").toNative());
    expect(linux).toHaveFile(WRAPPER, REAL_WRAPPER_LOOP);
  });

  it("is idempotent across startups: a second pass changes nothing", async () => {
    const fsLayer = bundle();

    await applyBundlePatches(deps(fsLayer, "win32"), testPath("/bundle").toNative());
    const workbench = await fsLayer.readFile(WORKBENCH);
    const wrapper = await fsLayer.readFile(WRAPPER);
    const simpleBrowser = await fsLayer.readFile(SIMPLE_BROWSER);

    await applyBundlePatches(deps(fsLayer, "win32"), testPath("/bundle").toNative());

    expect(await fsLayer.readFile(WORKBENCH)).toBe(workbench);
    expect(await fsLayer.readFile(WRAPPER)).toBe(wrapper);
    expect(await fsLayer.readFile(SIMPLE_BROWSER)).toBe(simpleBrowser);
  });

  it("applies the remaining patches when one target is missing", async () => {
    // No wrapper.js — the workbench patch must still land.
    const fsLayer = createFileSystemMock();
    fsLayer.$.setEntry(WORKBENCH, file(REAL_WORKBENCH));

    await applyBundlePatches(deps(fsLayer, "win32"), testPath("/bundle").toNative());

    expect(fsLayer).toHaveFileContaining(WORKBENCH, '?"selection":void 0');
  });

  it("never throws when the bundle is missing entirely", async () => {
    const fsLayer = createFileSystemMock();

    await expect(
      applyBundlePatches(deps(fsLayer, "win32"), testPath("/bundle").toNative())
    ).resolves.toBe(false);
  });

  it("reports a rewrite, so the caller knows the caches are now stale", async () => {
    const fsLayer = bundle();

    // The bundle on disk no longer matches what the IDE server may have served.
    await expect(
      applyBundlePatches(deps(fsLayer, "win32"), testPath("/bundle").toNative())
    ).resolves.toBe(true);
  });

  it("reports no rewrite once every patch is already applied", async () => {
    const fsLayer = bundle();

    await applyBundlePatches(deps(fsLayer, "win32"), testPath("/bundle").toNative());

    // Steady state: nothing changed, so nothing needs invalidating.
    await expect(
      applyBundlePatches(deps(fsLayer, "win32"), testPath("/bundle").toNative())
    ).resolves.toBe(false);
  });

  it("reports no rewrite when a patch merely drifted", async () => {
    // Nothing was written, so there is nothing to invalidate — a stale anchor
    // must not also cost a cache.
    const fsLayer = createFileSystemMock();
    fsLayer.$.setEntry(WORKBENCH, file("async writeText(y,w){return g.setClipboard(w,y)}"));

    await expect(
      applyBundlePatches(deps(fsLayer, "linux"), testPath("/bundle").toNative())
    ).resolves.toBe(false);
  });
});

// =============================================================================
// Failure policy: loud in dev, survivable for users
// =============================================================================

describe("when a patch no longer matches the bundle", () => {
  /** A bundle whose workbench upstream has reshaped past our anchor. */
  function driftedBundle(): MockFileSystemBoundary {
    const fsLayer = createFileSystemMock();
    fsLayer.$.setEntry(WRAPPER, file(REAL_WRAPPER_LOOP));
    fsLayer.$.setEntry(WORKBENCH, file("async writeText(y,w){return g.setClipboard(w,y)}"));
    return fsLayer;
  }

  it("throws in dev, so whoever bumped VSCODIUM_VERSION cannot miss it", async () => {
    const fsLayer = driftedBundle();

    await expect(
      applyBundlePatches(
        {
          fileSystemLayer: fsLayer,
          logger: createMockLogger(),
          platform: "linux",
          isPackaged: false,
        },
        testPath("/bundle").toNative()
      )
    ).rejects.toThrow(/osc52-clipboard/);
  });

  it("names every failing patch, not just the first", async () => {
    // Both targets drifted, on a platform where both patches run.
    const fsLayer = createFileSystemMock();
    fsLayer.$.setEntry(WRAPPER, file("for (const v of ignore) {"));
    fsLayer.$.setEntry(WORKBENCH, file("async writeText(y,w){return g.setClipboard(w,y)}"));

    await expect(
      applyBundlePatches(
        {
          fileSystemLayer: fsLayer,
          logger: createMockLogger(),
          platform: "win32",
          isPackaged: false,
        },
        testPath("/bundle").toNative()
      )
    ).rejects.toThrow(/osc52-clipboard, secret-storage-persistence, watcher-ignore-separators/);
  });

  it("logs and starts anyway when packaged: a stale anchor must not brick the app", async () => {
    const fsLayer = driftedBundle();
    const logger = createMockLogger();

    await expect(
      applyBundlePatches(
        { fileSystemLayer: fsLayer, logger, platform: "linux", isPackaged: true },
        testPath("/bundle").toNative()
      )
    ).resolves.toBe(false);

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("neither the original nor the patched shape found"),
      expect.anything()
    );
  });

  it("does not throw in dev when every patch applied or was already applied", async () => {
    const fsLayer = bundle();
    const devDeps = {
      fileSystemLayer: fsLayer,
      logger: createMockLogger(),
      platform: "win32" as const,
      isPackaged: false,
    };

    await expect(applyBundlePatches(devDeps, testPath("/bundle").toNative())).resolves.toBe(true);
    // Second startup: everything is already applied, still no throw.
    await expect(applyBundlePatches(devDeps, testPath("/bundle").toNative())).resolves.toBe(false);
  });
});
