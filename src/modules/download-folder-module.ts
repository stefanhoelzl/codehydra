/**
 * DownloadFolderModule — a download's save dialog opens in the folder of the
 * workspace on screen.
 *
 * Downloads come from the workspace iframes' shared session — a page in
 * CodeHydra's browser, or the editor itself — and Electron does not say which
 * frame started one. The user starts a download from what they are looking at,
 * so the workspace on screen is the one it belongs to. With none on screen the
 * dialog keeps its default (the OS downloads folder).
 */

import { getErrorMessage } from "../shared/error-utils";
import type { WorkspaceRef } from "../intents/contract";
import type { IntentModule } from "../intents/lib/module";
import type { Dispatcher } from "../intents/lib/dispatcher";
import type { Logger } from "../boundaries/platform/logging";
import type { SessionBoundary } from "../boundaries/shell/session";
import { APP_START_OPERATION_ID } from "../intents/app-start";
import { EVENT_WORKSPACE_SWITCHED } from "../intents/switch-workspace";
import {
  INTENT_RESOLVE_WORKSPACE,
  type ResolveWorkspaceIntent,
} from "../intents/resolve-workspace";
import { defineEvents, defineHooks } from "../intents/declarations";
import { Path } from "../utils/path/path";

export interface DownloadFolderModuleDeps {
  readonly dispatcher: Pick<Dispatcher, "dispatch">;
  readonly sessionLayer: Pick<SessionBoundary, "fromPartition" | "setDownloadDirectoryProvider">;
  /** The session the workspace iframes load in. */
  readonly sessionPartition: string;
  readonly logger: Logger;
}

export function createDownloadFolderModule(deps: DownloadFolderModuleDeps): IntentModule {
  /** The workspace on screen; a resolve that finishes after a later switch is dropped. */
  let activeRef: WorkspaceRef | null = null;
  let activeFolder: string | null = null;

  return {
    name: "download-folder",
    hooks: defineHooks({
      [APP_START_OPERATION_ID]: {
        start: {
          handler: (): Promise<void> => {
            const handle = deps.sessionLayer.fromPartition(deps.sessionPartition);
            deps.sessionLayer.setDownloadDirectoryProvider(handle, () => activeFolder);
            return Promise.resolve();
          },
        },
      },
    }),
    events: defineEvents({
      [EVENT_WORKSPACE_SWITCHED]: {
        handler: async (event): Promise<void> => {
          const payload = event.payload;
          activeRef = payload?.workspaceRef ?? null;
          activeFolder = null;
          if (!payload) return;
          const ref = payload.workspaceRef;
          try {
            const { workspacePath } = await deps.dispatcher.dispatch<ResolveWorkspaceIntent>({
              type: INTENT_RESOLVE_WORKSPACE,
              payload: { workspaceRef: ref },
            });
            if (activeRef === ref) activeFolder = new Path(workspacePath).toNative();
          } catch (error) {
            deps.logger.debug("Download folder not resolved", {
              workspace: ref,
              error: getErrorMessage(error),
            });
          }
        },
      },
    }),
  };
}
