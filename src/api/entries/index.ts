/**
 * The registry's contents.
 *
 * This is the one list. Everything the MCP, API server and CLI adapters expose is
 * assembled here, so a surface cannot gain or lose an operation by accident.
 */

import { OperationRegistry } from "../registry";
import type { Logger } from "../../boundaries/platform/logging";
import type { EntryDeps } from "./deps";
import { sealedProjectTypeOptions } from "../../intents/project-type-options";
import { workspaceEntries } from "./workspace";
import { metadataEntries } from "./metadata";
import { agentEntries } from "./agent";
import { vscodeEntries } from "./vscode";
import { notificationEntries } from "./notification";
import { appEntries } from "./app";
import { lockEntries } from "./lock";
import { configEntries } from "./config";
import { guideEntries } from "./guide";
import { pluginEntries } from "./plugin";
import { automationEntries } from "./automation";
import { wakeupEntries } from "./wakeup";
import { processEntries } from "./processes";
import { statsEntries } from "./stats";
import { ApiError } from "../errors";

export type { EntryDeps } from "./deps";

/**
 * What a caller supplies; the registry back-reference is wired here. Without
 * `projectTypes` the workspace entries take no project type options at all,
 * without `browserCdp` there is no CDP endpoint, and without `stats` no
 * statistics — what a test that is about something else wants.
 */
export type RegistryDeps = Omit<EntryDeps, "registry" | "projectTypes" | "browserCdp" | "stats"> &
  Partial<Pick<EntryDeps, "projectTypes" | "browserCdp" | "stats">>;

/** No CDP endpoint: what `browserCdp` answers when a caller gives none. */
const NO_BROWSER_CDP = { url: () => null };

function noStats(): never {
  throw new ApiError("failed", "No statistics are recorded.");
}

export function createRegistry(deps: RegistryDeps, logger: Logger): OperationRegistry {
  // The describe entry needs the finished registry it is itself a member of, so
  // the reference is closed over and filled in below rather than passed in.
  const box: { current?: OperationRegistry } = {};
  const full: EntryDeps = {
    ...deps,
    projectTypes: deps.projectTypes ?? sealedProjectTypeOptions(),
    browserCdp: deps.browserCdp ?? (() => NO_BROWSER_CDP),
    stats: deps.stats ?? { summary: noStats, events: noStats },
    registry: () => {
      if (!box.current) throw new Error("Registry accessed before construction finished");
      return box.current;
    },
  };

  box.current = new OperationRegistry([
    ...workspaceEntries(full),
    ...wakeupEntries(full),
    ...processEntries(full),
    ...statsEntries(full),
    ...metadataEntries(full),
    ...agentEntries(full),
    ...vscodeEntries(full),
    ...notificationEntries(full),
    ...lockEntries(full),
    ...appEntries(full, logger),
    ...configEntries(full),
    ...guideEntries(full),
    ...pluginEntries(full),
    ...automationEntries(full),
  ]);
  return box.current;
}
