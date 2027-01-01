/**
 * The CLI's view of the operation vocabulary.
 *
 * Exhaustive: a new operation fails to compile until this file says what it is
 * called on the command line. Paths are chosen for the command line rather than
 * derived from operation names — `ws` reads better than `workspace` in something
 * typed all day, and nesting differs from the domain's grouping.
 */

import type { OperationName } from "../names";
import type { InputShaping } from "../registry";

export interface CliMapping extends InputShaping {
  /** Subcommand path, e.g. `["ws", "delete"]` for `ch ws delete`. */
  readonly path: readonly string[];
  /**
   * Positional arguments, in order, mapped onto input fields. Describe appends
   * the entry's `trailingPositionals` to them.
   */
  readonly positionals?: readonly string[];
  /**
   * Callable but left out of `ch --help`: plumbing for a built-in, not a
   * command anyone should type. `lock hold` exists for `ch lock run`, and
   * typed by hand it would release the moment `ch` exits.
   */
  readonly hidden?: boolean;
  /**
   * The result is a document: printed as-is rather than as JSON when stdout is
   * not a TTY, since the reader that is never a TTY — an agent — is the one it
   * is for. `--format json` still forces JSON.
   */
  readonly text?: boolean;
  /**
   * As text, the result's lists of records print as tables below its other
   * fields, instead of as compact JSON on one line.
   */
  readonly tables?: boolean;
  /**
   * A string field that reads standard input when its value is `-`, so text
   * that is long or awkward to quote can be piped in (`… | ch ws agent message -`).
   */
  readonly stdin?: string;
  /** With `stdin`: an omitted field reads standard input too, as a filter does. */
  readonly stdinByDefault?: boolean;
}

export const CLI_MAP: Readonly<Record<OperationName, CliMapping | null>> = {
  "workspace.status": { path: ["ws", "status"] },
  "workspace.hibernate": { path: ["ws", "hibernate"] },
  "workspace.wake": { path: ["ws", "wake"] },
  "workspace.wakeup.set": {
    path: ["ws", "wakeup", "set"],
    positionals: ["script"],
    stdin: "script",
  },
  "workspace.wakeup.clear": { path: ["ws", "wakeup", "clear"] },
  "workspace.wakeup.show": { path: ["ws", "wakeup", "show"] },
  "workspace.wait-until": { path: ["wait-until"], text: true },
  "workspace.processes": { path: ["ws", "processes"] },
  // A project type's positional option (git's `base`) follows `name`: the
  // entry's `trailingPositionals`, so this map names no type's field.
  "workspace.create": { path: ["ws", "create"], positionals: ["name"] },
  "workspace.delete": { path: ["ws", "delete"] },
  "workspace.switch": { path: ["ws", "switch"], positionals: ["workspace"] },
  // No title clears it: argv cannot spell null, and `ch ws title ""` is not
  // portable (Windows PowerShell 5.1 drops an empty argument).
  "workspace.title": {
    path: ["ws", "title"],
    positionals: ["title"],
    defaults: { title: null },
  },
  "workspace.tag.list": { path: ["ws", "tag", "ls"] },
  "workspace.tag.set": { path: ["ws", "tag", "set"], positionals: ["name"] },
  "workspace.tag.remove": { path: ["ws", "tag", "rm"], positionals: ["name"] },

  "metadata.get": { path: ["ws", "metadata", "get"] },
  "metadata.set": { path: ["ws", "metadata", "set"], positionals: ["key", "value"] },

  "agent.session": { path: ["ws", "agent", "session"] },
  "agent.restart": { path: ["ws", "agent", "restart"] },
  "agent.open": { path: ["ws", "agent", "open"] },
  "agent.close": { path: ["ws", "agent", "close"] },
  "agent.message": {
    path: ["ws", "agent", "message"],
    positionals: ["text"],
    stdin: "text",
  },
  // Nests under the status command: `ch ws status` reads it, `ch ws status set`
  // reports it. Resolution is longest-path so the two never collide.
  "agent.status.set": { path: ["ws", "status", "set"], positionals: ["status"] },
  // Only the sidekick can witness the terminal event this reports.
  "agent.lifecycle": null,

  "vscode.command": { path: ["ws", "vscode-command"], positionals: ["command"] },
  // Split into the three forms below, which is the whole point of having them.
  "vscode.message": null,
  "vscode.notify": { path: ["ws", "notify"], positionals: ["message"] },
  "vscode.status-bar": { path: ["ws", "status-bar"], positionals: ["message"] },
  "vscode.ask": { path: ["ws", "ask"], positionals: ["message"] },
  "vscode.select": { path: ["ws", "select"], positionals: ["message"] },
  "vscode.input": { path: ["ws", "input"], positionals: ["message"] },
  "vscode.pick-file": { path: ["ws", "pick-file"], positionals: ["message"] },
  "vscode.browser": { path: ["ws", "browser"], positionals: ["url"] },
  "vscode.diff": { path: ["ws", "diff"], positionals: ["left", "right"] },
  "vscode.goto": { path: ["ws", "goto"], positionals: ["location"] },
  "vscode.preview": { path: ["ws", "preview"], positionals: ["path"] },
  "system.open": { path: ["ws", "open"], positionals: ["path"] },
  "notification.show": { path: ["notification", "show"], positionals: ["title"] },
  "notification.close": { path: ["notification", "close"], positionals: ["id"] },

  "project.list": { path: ["project", "list"] },
  "project.open": { path: ["project", "open"], positionals: ["target"] },
  "project.close": { path: ["project", "close"], positionals: ["project"] },
  "lock.take": { path: ["lock", "take"], positionals: ["name", "reason"] },
  "lock.release": { path: ["lock", "release"], positionals: ["name"] },
  "lock.list": { path: ["lock", "ls"] },
  "lock.hold": { path: ["lock", "hold"], positionals: ["name", "reason"], hidden: true },
  "plugin.automation.list": { path: ["plugin", "automation", "list"] },
  "plugin.automation.add": { path: ["plugin", "automation", "add"], positionals: ["name"] },
  "plugin.automation.remove": { path: ["plugin", "automation", "remove"], positionals: ["name"] },
  "plugin.list": { path: ["plugin", "list"] },
  "plugin.enable": { path: ["plugin", "enable"], positionals: ["id"] },
  "plugin.disable": { path: ["plugin", "disable"], positionals: ["id"] },
  "plugin.add": { path: ["plugin", "add"], positionals: ["source"] },
  "plugin.remove": { path: ["plugin", "remove"], positionals: ["name"] },
  "plugin.update": { path: ["plugin", "update"], positionals: ["name"] },
  "plugin.errors": { path: ["plugin", "errors"] },
  "plugin.schema": { path: ["plugin", "schema"] },
  // A filter: with no items given, they are read from standard input.
  "plugin.render": {
    path: ["plugin", "render"],
    positionals: ["template", "items"],
    stdin: "items",
    stdinByDefault: true,
  },
  "config.get": { path: ["config", "get"], positionals: ["key"] },
  "config.list": { path: ["config", "list"] },
  "config.set": { path: ["config", "set"], positionals: ["key", "value"] },
  "config.reset": { path: ["config", "reset"], positionals: ["key"] },
  log: { path: ["log"], positionals: ["level", "message"] },
  "report.issue": { path: ["report-issue"], positionals: ["description"] },
  "stats.summary": { path: ["stats", "summary"], tables: true },
  "stats.events": { path: ["stats", "events"] },
  guide: { path: ["guide"], positionals: ["section"], text: true },
};

/** Anything carrying a subcommand path can be resolved against argv. */
export interface HasPath {
  readonly path: readonly string[];
}

/**
 * Resolve an argv prefix to whichever candidate owns it, longest path first.
 *
 * Longest-first matters because paths nest: `ws status` and `ws status set` both
 * exist, and a shortest-first match would route `ch ws status set busy` to the
 * read command with a stray argument.
 *
 * Generic over the candidate so the `ch` binary can resolve against the
 * descriptors the running app sent it, using this same rule.
 */
export function resolvePath<T extends HasPath>(
  candidates: readonly T[],
  argv: readonly string[]
): { readonly match: T; readonly rest: readonly string[] } | undefined {
  const longest = candidates.reduce((max, c) => Math.max(max, c.path.length), 0);

  for (let depth = Math.min(argv.length, longest); depth > 0; depth--) {
    const prefix = argv.slice(0, depth).join(" ");
    const match = candidates.find((c) => c.path.join(" ") === prefix);
    if (match) return { match, rest: argv.slice(depth) };
  }
  return undefined;
}

/** Resolve against the static map. Used by tests and anything in-process. */
export function resolveCliPath(
  argv: readonly string[]
): { name: OperationName; mapping: CliMapping; rest: readonly string[] } | undefined {
  const candidates = (Object.entries(CLI_MAP) as [OperationName, CliMapping | null][])
    .filter(([, mapping]) => mapping !== null)
    .map(([name, mapping]) => ({ name, mapping: mapping!, path: mapping!.path }));

  const resolved = resolvePath(candidates, argv);
  if (!resolved) return undefined;
  return { name: resolved.match.name, mapping: resolved.match.mapping, rest: resolved.rest };
}
