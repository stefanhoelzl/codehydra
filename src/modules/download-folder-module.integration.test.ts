// @vitest-environment node
/**
 * Integration tests for DownloadFolderModule through the Dispatcher: the
 * download folder follows the workspace on screen, resolved by the real
 * workspace:resolve against the test workspaces.
 */

import { describe, it, expect } from "vitest";
import { z } from "zod/v4";
import { createMockDispatcher } from "../intents/lib/dispatcher.test-utils";
import type { Operation, OperationSchemas } from "../intents/lib/operation";
import { createMinimalOperation } from "../intents/lib/operation.test-utils";
import { registerTestInfrastructure } from "../intents/operations.test-utils";
import {
  INTENT_APP_START,
  APP_START_OPERATION_ID,
  type AppStartIntent,
} from "../intents/app-start";
import { EVENT_WORKSPACE_SWITCHED, type WorkspaceSwitchedEvent } from "../intents/switch-workspace";
import type { WorkspaceRef } from "../intents/contract";
import type { ProjectId, WorkspaceName } from "../shared/api/types";
import { projPath, wsPath, workspaceRefIn } from "../shared/test-fixtures";
import { createSessionBoundaryMock } from "../boundaries/shell/session.state-mock";
import { SILENT_LOGGER } from "../boundaries/platform/logging.test-utils";
import { Path } from "../utils/path/path";
import { projectRefOf } from "../utils/ref";
import { createDownloadFolderModule } from "./download-folder-module";

const PARTITION = "persist:test";
const PROJECT = projPath("/projects/app");
const FEAT_PATH = wsPath("/projects/app/workspaces/feat");
const FEAT = workspaceRefIn(PROJECT, "feat");
const GONE = workspaceRefIn(PROJECT, "gone");

const permissive = (type: string) =>
  ({ type, payload: z.unknown(), result: z.unknown() }) satisfies OperationSchemas;

const INTENT_TEST_SWITCH = "test:switch";

/** Emits workspace:switched for the ref it is given, or null for none. */
const switchOperation: Operation<ReturnType<typeof permissive>> = {
  id: "test-switch",
  schemas: permissive(INTENT_TEST_SWITCH),
  async execute(ctx): Promise<void> {
    const ref = ctx.intent.payload as WorkspaceRef | null;
    const event: WorkspaceSwitchedEvent = {
      type: EVENT_WORKSPACE_SWITCHED,
      payload:
        ref === null
          ? null
          : {
              projectId: "app-1" as ProjectId,
              projectName: "app",
              projectRef: projectRefOf(ref),
              workspaceName: "feat" as WorkspaceName,
              workspaceRef: ref,
              metadata: {},
            },
    };
    ctx.emit(event);
  },
};

async function setup() {
  const dispatcher = createMockDispatcher();
  registerTestInfrastructure(dispatcher, {
    workspaces: {
      [FEAT_PATH]: { projectPath: PROJECT, workspaceName: "feat" as WorkspaceName },
    },
    projects: { [PROJECT]: { projectId: "app-1" as ProjectId } },
  });
  dispatcher.registerOperation(
    createMinimalOperation(APP_START_OPERATION_ID, INTENT_APP_START, "start", {
      throwOnError: false,
    })
  );
  dispatcher.registerOperation(switchOperation);
  const sessionLayer = createSessionBoundaryMock();
  dispatcher.registerModule(
    createDownloadFolderModule({
      dispatcher,
      sessionLayer,
      sessionPartition: PARTITION,
      logger: SILENT_LOGGER,
    })
  );
  await dispatcher.dispatch<AppStartIntent>({ type: INTENT_APP_START, payload: {} });

  const handle = sessionLayer.fromPartition(PARTITION);
  const folder = (): string | null => {
    const provider = sessionLayer.$.sessions.get(handle.id)?.downloadDirectoryProvider;
    if (!provider) throw new Error("no download folder provider registered");
    return provider();
  };
  const switchTo = (ref: WorkspaceRef | null) =>
    dispatcher.dispatch({ type: INTENT_TEST_SWITCH, payload: ref });

  return { folder, switchTo };
}

describe("DownloadFolderModule", () => {
  it("keeps the dialog's default before any workspace is on screen", async () => {
    const { folder } = await setup();

    expect(folder()).toBeNull();
  });

  it("opens the save dialog in the workspace on screen", async () => {
    const { folder, switchTo } = await setup();

    await switchTo(FEAT);

    await expect.poll(folder).toBe(new Path(FEAT_PATH).toNative());
  });

  it("goes back to the default when no workspace is on screen", async () => {
    const { folder, switchTo } = await setup();
    await switchTo(FEAT);
    await expect.poll(folder).not.toBeNull();

    await switchTo(null);

    expect(folder()).toBeNull();
  });

  it("keeps the default for a workspace it cannot resolve", async () => {
    const { folder, switchTo } = await setup();

    await switchTo(GONE);

    expect(folder()).toBeNull();
  });
});
