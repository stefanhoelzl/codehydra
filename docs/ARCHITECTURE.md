# CodeHydra Architecture

## Quick Navigation

| Section                                                 | Description                          |
| ------------------------------------------------------- | ------------------------------------ |
| [System Overview](#system-overview)                     | High-level architecture              |
| [Core Concepts](#core-concepts)                         | Project, Workspace, Views            |
| [Component Architecture](#component-architecture)       | Main components and their roles      |
| [Intent-Based Architecture](#intent-based-architecture) | Intent dispatcher, operations, hooks |
| [Theming System](#theming-system)                       | CSS variables and VS Code theming    |
| [Logging](#logging-system)                              | Log levels, files, and debugging     |

**Related Documentation:**

- [INTENTS.md](INTENTS.md) - Intent system implementation, platform abstractions, mock factories
- [AGENT_PROVIDERS.md](AGENT_PROVIDERS.md) - Agent provider interface, status tracking, MCP integration
- [PATTERNS.md](PATTERNS.md) - IPC, UI, and CSS implementation patterns

---

## System Overview

```
┌──────────────────────────────────────────────────────────────────────────┐
│                        CodeHydra Application                             │
├──────────────────────────────────────────────────────────────────────────┤
│  Main Process (Electron)                                                 │
│  ┌───────────────┐  ┌───────────────┐  ┌───────────────────────────────┐│
│  │Window Manager │  │ UiViewManager │  │ App Services                  ││
│  │ BaseWindow    │  │ single UI view│  │ ├─ Git Worktree Provider      ││
│  │ resize/bounds │  │ session/focus │  │ ├─ IDE Server Manager         ││
│  │               │  │ mode/devtools │  │ ├─ Project Store              ││
│  └───────────────┘  └───────────────┘  │ └─ Agent Server Managers      ││
│                                        └───────────────────────────────┘│
├──────────────────────────────────────────────────────────────────────────┤
│  UI Layer (the single WebContentsView — Svelte renderer)                 │
│  ┌─────────┐ ┌──────────────────────────────────────────────────┐       │
│  │ Sidebar │ │ Workspace iframes (VSCodium, one per             │       │
│  │ dialogs │ │ non-hibernated workspace; only .active visible)  │       │
│  │ overlays│ │ ┌───────────┐ ┌───────────┐ ┌───────────┐        │       │
│  │         │ │ │Workspace 1│ │Workspace 2│ │Workspace 3│        │       │
│  │         │ │ │ (visible) │ │ (hidden)  │ │ (hidden)  │        │       │
│  │         │ │ └───────────┘ └───────────┘ └───────────┘        │       │
│  └─────────┘ └──────────────────────────────────────────────────┘       │
└──────────────────────────────────────────────────────────────────────────┘
```

## Core Concepts

### Project vs Workspace

| Concept   | What it is                                    | Viewable       | Actions              |
| --------- | --------------------------------------------- | -------------- | -------------------- |
| Project   | Git repository (main directory), local or URL | No             | Close, Add workspace |
| Workspace | Git worktree CodeHydra manages                | Yes (VSCodium) | Select, Remove       |

**Key behavior:**

- The main git directory is the PROJECT: a container, never a workspace. It is a local path or a clone CodeHydra made from a git URL (see [Remote Projects](#remote-projects-cloned-from-url)).
- Only managed git worktrees are WORKSPACES (viewable in the embedded IDE, VSCodium). Which worktrees count as managed: [Worktree Discovery Logic](#worktree-discovery-logic).
- A project with no managed worktrees (e.g. a fresh clone) has 0 workspaces. With no workspace active, the main view shows the New workspace form (the creation ground state).
- Workspaces are not separate views: the app has one WebContentsView (the Svelte UI), and each workspace renders as a VSCodium iframe inside its DOM (the `WorkspaceFrames` component). See [View Architecture](#view-architecture).

**Workspace names.** A workspace is named once, after its branch when it is created or adopted, and keeps that name whatever is checked out later: the name is part of its identity (its [ref](#refs)). A detached HEAD falls back to the worktree's directory name (un-sanitized, `%` back to `/`, for a worktree under CodeHydra's own workspaces directory; `:` replaced by `-`). The name is recorded in the protected `name` metadata key: by the workspace registry when a workspace is created, by git's discovery for a workspace from before names were recorded (`NAME_METADATA_KEY`, `legacyWorkspaceName`, `src/boundaries/platform/git-worktree-provider.ts`). Creation refuses a name a workspace of the project already has, compared case-insensitively, even if that workspace has since switched branches: the registry checks it before the type's "create" handler runs (`WORKSPACE_NAME_FREE_CAPABILITY`, `src/modules/workspace-registry-module.ts`).

The name is therefore never the path basename: `feature/x` lives in the directory `feature%x` (`sanitizeWorkspaceName`, `src/boundaries/platform/paths.ts`), an adopted directory can be called anything, and `Path` lowercases on Windows. Code that needs a workspace's name looks it up (`workspace:resolve`) or reads it from the ref (`workspaceNameOf`), never derives it from a path.

### Refs

A ref is the one identity a workspace or project has (`src/utils/ref.ts`):

```
ch::<machine>::<type>::<identifier>            ProjectRef
ch::<machine>::<type>::<identifier>::<name>    WorkspaceRef
```

e.g. `ch::local::git::github.com/org/codehydra::feature/x`.

- **machine**: only `local` exists today.
- **type**: the project type that owns the project (`^[a-z][a-z0-9-]*$`): `git`, and `scratch` for the built-in Scratch project (`ch::<machine>::scratch::scratch`).
- **identifier**: what the type names the project by, derived by the type's module from its config and reported as `identifier` on `project:open`'s `resolve` hook. Core never derives it. Git (`src/modules/git/ref.ts`) names a project with a remote URL on record (a managed clone) by its normalized origin (`normalizeGitUrl`), any other by its checkout path (`Path`-normalized, so lowercased on Windows). Neither changes when CodeHydra moves a clone or the workspaces root. The project store refuses to open a second project with a ref an open one has.
- **name**: the workspace's name, fixed at creation (see Workspace names above), independent of the branch checked out later. It never contains `:`.

A ref is read as `ch`, the machine and the type, then the identifier up to the last `::`; the identifier is kept verbatim and never escaped, since a checkout path may contain anything. A ref therefore cannot say on its own whether it names a project or a workspace: the reader always knows which kind it expects (`parseProjectRef` / `parseWorkspaceRef`).

Refs from before project types (`ch::<machine>::<project>[::<name>]`) are read as git: their project part is an origin or an absolute path, so it holds a `/` and its first segment never matches the type pattern. They are input only — `asProjectRef` / `asWorkspaceRef` return today's form, so every ref accepted from outside (`--workspace` / `--project`, MCP, the API, plugin actions, a Claude hook's `X-CH-Workspace`) is canonical before it is compared. The state.json values that hold refs are rewritten when read: `plugins.state` trust keys and `auto-workspaces` entries by the plugin module's startup migration, `sidebar.collapsed-projects` by its validation.

There is one canonical spelling per workspace, so refs are compared with `===` and used as `Map` keys. Intents, events, IPC payloads and module maps carry refs, typed as the zod-branded `WorkspaceRef` / `ProjectRef` (`src/intents/contract.ts`). Build them only with `makeWorkspaceRef` / `makeProjectRef` (git: `gitProjectRef`), never by hand.

An operation resolves a ref once (`workspace:resolve` / `project:resolve`); its hook contexts then carry the record's `workspacePath` / `projectPath` beside the ref, for the handlers that touch files or processes.

Short forms (`test-0`, `app::test-0`, a project path, `<type>::<identifier>`, or an origin — naming no type, so git) are input only, resolved against the open projects where the field says which kind it is (`splitWorkspaceReference`, `splitTypedProjectReference`). Agents get their workspace's ref as `_CH_WORKSPACE`; plugin hooks get `workspace` / `project` refs in their input beside the paths (`src/modules/plugin-module/hook-map.ts`).

### Worktree Discovery Logic

`discover()` (`src/boundaries/platform/git-worktree-provider.ts`) lists a project's worktrees, prunes stale ones (directory deleted outside CodeHydra), and returns only the managed ones. A worktree is managed when either:

- it lives under the project's workspaces directory, or under one the project had before a workspaces-root migration (`paths.workspaces-previous`), whatever is checked out there (detached HEADs included), or
- the user adopted it in the add-project picker, which records the `external` tag (`tags.external`) in its metadata file, `.git/worktrees/<id>/codehydra.json`. The picker is offered only on an interactive add of a local path, and lists the worktrees that are not yet managed.

Every other worktree of the repository is skipped with a `[worktree] Skipping unmanaged worktree` warning: an agent's `isolation: "worktree"` scratch space, or a worktree the user made by hand and did not adopt. A metadata file alone never makes a worktree managed; only the location or the tag does.

| Location                      | Type                              | Discovered as Workspace?    |
| ----------------------------- | --------------------------------- | --------------------------- |
| Main git directory            | Original clone                    | NO, this is the PROJECT     |
| App-managed worktrees         | Created under the workspaces dir  | YES                         |
| Adopted worktrees             | Picked in the add-project picker  | YES (`external` tag)        |
| Other worktrees anywhere else | `git worktree add`, agent scratch | NO (skipped with a warning) |

Example - user opens `~/projects/myrepo`:

```
~/projects/myrepo/                              → PROJECT (not a workspace)
~/projects/myrepo-feature/                      → WORKSPACE only if adopted in the picker
~/.local/share/codehydra/.../workspaces/feat/   → WORKSPACE (app worktree)
```

### Worktree Storage (Platform-Specific)

New worktrees are created only in the managed location, `<root>/projects/<name>-<hash>/workspaces/`. The root is the data root unless the `paths.workspaces` state key names another folder (e.g. a Windows Dev Drive); managed clones follow it to `<root>/remotes/`. It is state, not a setting: only a migration writes it. Every reader goes through `WorkspacesRoot` (`src/modules/workspaces-root/`), which reads it on each call.

| Platform    | Data root (default workspaces root)        |
| ----------- | ------------------------------------------ |
| Linux       | `~/.local/share/codehydra/`                |
| macOS       | `~/Library/Application Support/Codehydra/` |
| Windows     | `%LOCALAPPDATA%\Codehydra\`                |
| Development | `./app-data/`                              |

New worktrees are created only under the current root. Discovery also counts worktrees under a previous root and adopted ones elsewhere (see [Worktree Discovery Logic](#worktree-discovery-logic)).

**Changing the root.** The settings dialog shows the root read-only (a `SettingsExtraRow` the module contributes); its **Change…** opens the module's dialog, which checks the folder (empty, writable, not inside a project or the data/bundles root), confirms, writes `paths.workspaces-pending` and relaunches. The app:start `migrations` hook runs a pending request on the starting screen before any project opens, without asking; a check problem or a failure offers Retry / Continue with current folder (drops the request) / Quit (keeps it, as a crash does). The migration moves managed clones and nothing else: worktrees stay in place so agents keep their conversations and editors their state, and new worktrees go to the new root. The switch records each old workspaces directory that still holds worktrees (`paths.workspaces-previous`): discovery counts a worktree there as CodeHydra's own on any branch, detached included, the way it counts one under the current root — no tag, so nothing ties ownership to a branch. The switch (`paths.workspaces`, clearing the request) is the commit point: failures before it are undone (copies deleted, `git worktree repair` pointed back); after it they are reported. Earlier versions adopted the worktrees with the `external` tag instead; once (`paths.workspaces-adoptions-converted`), before settling the root, `convert-adoptions.ts` records the directory of every tagged worktree inside a `…/projects/<project>/workspaces/` directory and removes its tag (a picker adoption elsewhere keeps its tag). Path-keyed state (`auto-workspaces`, screenshots) is moved by each owner (`moveProjects`). Earlier releases kept the wanted root in config (`paths.workspaces`) and the one in use in state (`paths.workspaces-current`); the hook carries the latter over, turns a differing former into a request, and resets both. The new folder is recorded with symlinks and junctions resolved, because git reports worktree paths resolved and ownership is a path-prefix test. See `src/modules/workspaces-root/migrate.ts`.

**Badge colors.** Every open project's record (`<dataRoot>/projects/<…>/config.json`) keeps the index of its sidebar badge color. The project store (`project-store-module`) assigns it at open: the record's own index unless another open project has it, else the lowest free one (`assignColor`; they repeat once all `PROJECT_COLOR_COUNT` are taken). Closing deletes the record, which frees the color. The presenter reads it through `projectColor` into `UiProjectRow.colorIndex`; the palette itself lives in the renderer (`sidebar-model.ts`).

### Remote Projects (Cloned from URL)

Projects can be created by cloning from a git URL. A "remote" (managed) project is identified by its URL, not by where its clone sits. `<root>` is the workspaces root (the data root by default, see above):

```
<root>/remotes/<repo-name>-<url-hash>/<repo-name>/    # The clone (a bare clone) — the project's path
<dataRoot>/projects/<repo-name>-<url-hash>/config.json # The record: {"type": "git", "config": {"remoteUrl": "..."}, "color": n}
<root>/projects/<repo-name>-<path-hash>/workspaces/   # Its worktrees, named after the clone path like any project
```

**Key differences from local projects:**

- **URL-named record**: the record's git config holds `remoteUrl` (and, like every record, the project's badge `color`); the path is derived from it (`managedClonePath` in `src/boundaries/platform/paths.ts`), so nothing stored names the clone's location and the clone can move. A record is written this way only when the clone sits exactly where its URL derives; otherwise it keeps `{path, remoteUrl}` under the path-named directory (`src/modules/git/records.ts`)
- **Ref by origin**: the project's [ref](#refs) uses the normalized origin, not the path
- **Duplicate detection**: Cloning the same URL returns the existing clone (the clone directory is derived from the normalized URL); a URL that is a path on this machine is refused ("Open the folder instead")
- **Deletion option**: When closing a remote project, users can optionally delete the clone and its project directories

**URL normalization** (`normalizeGitUrl`, `src/utils/url-utils.ts`), used for duplicate detection and refs:

- Protocol removed; SSH form `git@host:path` becomes `host/path`
- Hostname and path converted to lowercase
- `.git` suffix removed
- Credentials stripped
- Trailing slashes removed
- Non-default port numbers preserved

### Locks

`ch lock take|release|ls` (MCP `lock_take` / `lock_release` / `lock_list`) manages single-holder resources shared across workspaces: one phone, one port. The table is in memory in `src/modules/lock-module.ts`; the `lock.*` registry entries (`src/api/entries/lock.ts`) reach it through `EntryDeps.locks`. There are no lock intents, like `awaitDeletion`; if a second consumer ever needs to react to lock changes, the escape hatch is one event-only `lock:changed` intent dispatched after every table change.

- **Held by the workspace, not a process.** `take` returns once the lock is granted and the hold outlives the call, across agent turns and idle time. It is released by `ch lock release`, by hibernation, or by deletion (project close deletes its workspaces at runtime). Closing the agent terminal does not release it, since the lock may have been taken from a regular terminal.
- **Queueing.** Waiters queue FIFO and are granted atomically on release. A waiter whose caller disconnects leaves the queue. Re-taking a lock the workspace already holds succeeds immediately and changes nothing (reentrant); the answer carries `acquired: false` plus the hold's `held` age and `reason`. `noWait` fails at once as `conflict` instead of queueing; MCP `lock_take` defaults `noWait: true`.
- **Sub-agents share it.** Every agent of a workspace is the same holder, sub-agents included, so a lock does not keep sub-agents of one workspace apart; the parent agent sequences them. A sub-agent in its own worktree (Claude's `isolation: "worktree"`) stands in no workspace, so `ch` resolves none from its cwd; `--workspace` or MCP (whose connection carries the parent's `_CH_WORKSPACE`) names the parent's. Per-sub-agent holders were rejected: a sub-agent's environment is identical to its parent's, and release would still be per workspace.
- **No implicit steal.** A stuck lock is broken with `ch lock release <name> --workspace <holder>`.
- **Deadlock refusal.** A take that would close a wait-for loop is refused at once as `conflict`, naming the loop. A waiter waits on the holder **and** on everyone queued ahead, since FIFO hands the lock to them first.
- **Scope.** `--scope global` (default: every workspace of every open project contends) or `project` (only the caller's project).
- **Sidebar.** Held and awaited locks show as `tags.lock` (🔒) and `tags.lock-wait` (⏳) metadata tags. The tags persist but the table does not, so they are reconciled on `workspace:created`.
- **`ch lock run <name>[,<name>…] [-- <cmd…>]`** (`src/cli/lock-run.ts`) is a CLI built-in over the hidden `lock.hold`: one call per name, in name order, and a failed take releases the ones already acquired. `lock.hold` releases when the caller's connection closes, via `OperationContext.signal` (aborted per connection by the API server adapter), so a killed run frees its locks. It spawns the command asynchronously (`src/cli/main.ts`) so socket heartbeats keep flowing. With no command it holds until killed.

### Usage Statistics

`src/modules/stats/` records how long the user and the agents work, always on, in `<dataRoot>/stats.db` (SQLite through `DatabaseBoundary`), never sent anywhere.

- **An event log.** `user.active`/`user.inactive`, `agent.busy`/`agent.idle` and `workspace.created/deleted/hibernated/woken`, each with an instance id: a workspace reusing a name is a new instance. Every number is derived from it at read time (`report.ts`), split at local midnight.
- **User activity** (`recorder.ts`) = a selected workspace, a focused window, and `ViewBoundary.onBeforeInputEvent` / `onMouseInput` within 2 minutes. Both fire for nested iframes; the wheel in one does not. Input an agent dispatches over the CDP endpoint is announced by BrowserCdpModule (`onAgentInput`) and ignored.
- **Agent time** weighs each busy period by how many agents worked: `workingAgents` on the busy status of `agent:status-updated`, counted by the providers (Claude: `trackWorkingAgents` in `hook-status.ts`; OpenCode: busy child sessions). A changed number is another `agent.busy`. While only background shells or monitors keep a workspace busy the number is 0: no agent time, but **shell only** time, summed over workspaces (Claude only; recorded as 1 agent before this existed).
- **Estimated ends.** An alive timestamp is saved every minute. A period left open by a crash, or spanning a sleep, ends at the last one, with `estimated` set.
- **Readers**: the statistics dialog (a `stats` form section, queried by change events) and the `stats.*` registry entries.

### Wakeups

A workspace may carry one wakeup (`src/modules/wakeup-module.ts`) that decides when it wakes from hibernation, usually set by its own agent before it goes to sleep: a script ("wake me when CI on PR #12 finishes"), always bounded by a timeout counted from `hibernated-at` (default 14 days, `--timeout <duration>|never`), so a wakeup that never comes cannot leave a workspace asleep and forgotten. A timeout alone is a wakeup too; a hibernation without any wakeup has none.

- **Set / clear / show.** `ch ws wakeup set` or `ch ws hibernate` with `--wakeup <script>` and/or `--timeout` (MCP `workspace_set_wakeup` / `workspace_hibernate`; automation items too) sets it, replacing the old one as a whole; `ch ws wakeup clear` (MCP `workspace_clear_wakeup`) removes it. It is stored as JSON `{script?, shell?, env?, blocking?, timeoutSeconds?}` (`timeoutSeconds` absent: the default; null: none) in the protected `wakeup` metadata key, so it survives a restart; the sidebar lists such a hibernated workspace as automated (after the other hibernated ones, in its own color) with a one-line description as its tooltip. Older versions also set a `tags.wakeup` (⏰) tag; it is no longer written, never shown, and cleared with the wakeup.
- **Running the script.** While the workspace is hibernated, the poll (`poll:tick`) runs the script in the worktree: every tick for its first day asleep (from `hibernated-at`), then every 15 minutes, then every 2 hours after a week — a script not due is left out of the tick and reported as waiting (`markWaiting`), so its failure stands; one just set (or after a restart) runs on the next tick. Stdout `{"action":"wake","message"?}` wakes it in place (no switch) and sends the message, if any, to its agent signed `CodeHydra · wakeup`. Empty output or `{"action":"keep"}` keeps it asleep. A failure (or output that is not that JSON) wakes it too, telling its agent the failure, the end of its output and its log directory — a broken script must not leave a workspace asleep for good; a temporary failure (exit 75, a timeout) does so only once it has gone on for the poll module's ten-minute grace. The poll module still reports the failure.
- **Blocking scripts.** A wakeup with `blocking` (`--wakeup-blocking`, `wakeup set --blocking`) is not polled: the module runs its script itself through the one `ScriptRunner` (secrets fetched first, no timeout) from `workspace:hibernated`, from a set on a hibernated workspace, and from every tick's `collect` for one not running (what starts them after a restart, and again after exit 75). Its return wakes the workspace — exit 0 with its stdout as the message, any other exit with the failure; exit 75 waits for the next tick until the ten-minute grace is over. `workspace:woken`, `workspace:deleted`, a new set and app:shutdown's `stop` abort it (killing its process tree); a run that ends after `drain` is no news. It is what `ch wait-until` is made for.
- **Timeout.** Checked in every tick's `collect`: a hibernated workspace whose `hibernated-at` plus its timeout has passed is woken (its script not run), its agent told so.
- **Wakes run detached.** A wake with a message waits for the woken agent to come up (a minute or more); the poll tick does not wait with it.
- **Waiting for workspaces (`ch wait-until`).** `waitUntil` on the same module (the `workspace.wait-until` entry, CLI only: it blocks) holds one waiter per call until its watched workspaces are in their states — any one, or every one with `all` (a met watch stays counted). State-based: a watch is met while its workspace is in the state (`hibernated` metadata), and a workspace no longer listed has met every state; the entry takes a full ref that is not open as gone, so a script started again after a restart is answered. Checked on `workspace:deleted` (real deletions only), `project:closed`, `workspace:hibernated` and `workspace:woken` — each event's own news overriding the list, which may lag it — and on every tick's `collect`. app:shutdown's `drain` stops it: quitting tears projects down, which is no news. A caller that goes away (`OperationContext.signal`) ends its wait.
- **No delete action, by design.** A script that decides the workspace is done wakes it with a message asking its agent to delete it.
- **One-shot.** Any `workspace:woken` (the wakeup's own, the user's, an automation's) clears the wakeup and its tag.
- **Status.** The script's last run is kept in memory and shown by `ch ws wakeup show` and in `ch ws status`.

## View Architecture

The app owns exactly **one WebContentsView**: the UI layer (Svelte renderer).
Workspaces render as `<iframe>` elements inside its DOM (`WorkspaceFrames`
component), derived declaratively from the `frames` map of the `UiState` snapshot:

- **Mount**: every non-hibernated workspace with an IDE server URL gets an
  iframe, eagerly (instant switching). URLs arrive on `workspace:created`;
  `project:opened` announces a project before any of its workspaces is open,
  so its rows carry none.
- **Visibility**: only the active workspace's iframe is `display: block`
  (`.active` class). Inactive iframes are `display: none`, so Chromium
  suspends their paint/layout. Iframes are cross-origin OOPIFs — each keeps
  its own renderer process, so the memory profile matches the previous
  shared-host design.
- **Unmount**: hibernating a workspace (metadata flip) or removing it
  (`workspace:removed`) drops the iframe from the DOM.
- **Focus**: switching to a workspace focuses its iframe (rAF-deferred past
  layout); an injected in-frame tracker (`installChildFrameScript`) restores
  the last-focused element inside VSCodium. Focus is routed by mode —
  entering shortcut mode blurs the frame so navigation keys stay in the UI.
- **Loading indication**: a row whose workspace is not open yet — a creation
  (`workspace:loading`) or a discovered worktree `project:opened` announced —
  shows a spinner until its `workspace:created` (`creating` / `loading` row
  status), and while it is the active one the presenter shows the
  "Loading workspace..." panel over its missing frame. A failed open
  (`workspace:create-failed`) turns an announced row `open-failed` (Retry =
  wake, Delete) instead of removing it. The startup "Loading workspace..."
  modal lasts only until every startup `project:open` has emitted
  `project:opened` or `project:open-failed` (the presenter tracks them with an
  interceptor; `app:started` ends it at the latest), then lands on the topmost
  awake row of an expanded project (nothing active, so the creation panel, when
  no expanded project has one). No view-level load tracking exists.
- **Recovery**: `frame-watchdog-module` has two witnesses for a frame that
  stays mounted but no longer shows a workbench. All workspace iframes share
  one renderer process, and Electron emits no event when a subframe's process
  dies — but the frame's `WebFrameMain` reports `isDestroyed()`. The module
  polls that every 2 s (`getDeadFrameIds` → `ViewBoundary.getDeadChildFrameIds`)
  and on any dead frame reloads every frame (`reloadFrames` →
  `__chReloadFrames`), since they all shared the process; each dead frame is
  reloaded once. A workbench that shuts down or navigates away on its own
  lives in a live process, so the second witness is its sidekick: a
  disconnect we did not cause (not hibernate/delete/quit) that is not followed
  by a reconnect within 15 s reloads that one frame (`reloadFrame` →
  `__chReloadFrame`), once. Every committed navigation of a workspace frame is
  logged (`Workspace frame navigated`), and every failed load other than an
  abort (`Workspace frame failed to load`), so a report shows where a frame
  went.

The main process side is a slim `UiViewManager`: UI view lifecycle
(create/load/bounds-on-resize/destroy), the shared session's
header/permission handlers, `window.open` interception, keyboard and
devtools capability targets (webContents-level, so they see input typed in
iframes), pure mode state, mode-routed focus, and active-workspace
screenshot capture (full-view capture clipped to the iframe's rect via a
renderer hook).

### UI Modes

The mode (`workspace`/`shortcut`/`dialog`/`hover`) is **computed in main by the
presenter** (priority `shortcut > dialog > hover > workspace`) from state it
owns — open dialogs, shortcut activation, and the renderer's last hover
`ui:event` — and shipped in the `UiState` snapshot as `ui.mode`. The renderer
reads mode only from the snapshot; there is no renderer→main `setMode` and no
`mode-changed` round trip. Since everything is one DOM tree, "raising the UI"
is CSS stacking, not view z-order: the sidebar, overlays, panel, and dialogs
simply have higher z-index than the frames container.

## Component Architecture

### Main Process Components

| Component       | Responsibility                                                         |
| --------------- | ---------------------------------------------------------------------- |
| Window Manager  | BaseWindow lifecycle, resize handling, minimum size, overlay icons     |
| UiViewManager   | Single UI view lifecycle, session handlers, mode state, focus, capture |
| Badge Manager   | App icon badge showing count of idle workspaces (platform-specific)    |
| IPC Handlers    | Bridge between renderer and services                                   |
| Preload Scripts | Secure IPC exposure, keyboard capture                                  |

### Preload Scripts

| Script           | Used By  | Purpose                                            |
| ---------------- | -------- | -------------------------------------------------- |
| preload/index.ts | UI layer | Expose IPC API for sidebar, dialogs, shortcut mode |

**Note**: Workspace iframes have NO preload script (preload scripts do not run in subframes), so IDE server content cannot reach `window.api`. Keyboard capture is handled via main-process `before-input-event` on the UI view's webContents, which sees input typed inside iframes.

### App Services (pure Node.js, no Electron deps)

Services are pure Node.js for testability without Electron:

| Service                      | Responsibility                                                                                     | Status      |
| ---------------------------- | -------------------------------------------------------------------------------------------------- | ----------- |
| Git Worktree Provider        | Discover worktrees (not main dir), create, remove                                                  | Implemented |
| IDE Server (IdeServerModule) | Download/start/stop the embedded IDE server + per-workspace files, behind the `IdeServer` boundary | Implemented |
| Project Store                | Persist open projects across sessions                                                              | Implemented |
| OpenCode Server Manager      | Spawn/manage one `opencode serve` per workspace                                                    | Implemented |
| OpenCode Status Provider     | SSE connections, status aggregation                                                                | Implemented |
| VS Code Setup Service        | First-run extension and config installation                                                        | Implemented |
| Hooks Module                 | Run a repository's own `.codehydra` scripts at curated lifecycle moments                           | Implemented |
| NetworkLayer                 | HTTP, SSE, port operations, local sockets (HttpClient, SseClient, PortManager, LocalSocketClient)  | Implemented |
| ApiServer                    | Socket.IO server for VS Code extension communication                                               | Implemented |
| McpServerManager             | MCP server for AI agent workspace API access                                                       | Implemented |
| PosthogModule                | PostHog analytics for DAU, version, platform, errors                                               | Implemented |
| AutoUpdater                  | Check for updates daily, apply on quit (electron-updater)                                          | Implemented |
| AutoTaggingModule            | Tag newly created workspaces `new`, clear the tag on first switch (`auto-tag.new`)                 | Implemented |

### IDE Server boundary

The embedded browser IDE that renders inside each workspace iframe is abstracted
behind the **`IdeServer`** boundary (`src/modules/ide-server-module/`). The
generic `IdeServerModule` owns the distribution-agnostic lifecycle — download,
spawn, health-poll, resume, extension install, and per-workspace
`.code-workspace` files — and delegates every distribution-specific fact
(download coordinates, serve args, readiness probe, folder/workspace URL scheme,
remote-cli invocation, node path) to a per-distribution descriptor.

One implementation ships: **VSCodium reh-web** — the official build (Open VSX,
first-class Windows). It runs on a fixed port (25448) so it keeps a stable
IndexedDB origin. The `code`/`ch-*` terminal wrapper scripts are
distribution-agnostic: the module passes the descriptor's concrete
remote-cli/node paths as env vars (`_CH_IDE_REMOTE_CLI`, `_CH_IDE_NODE`), so the
descriptor is the only distribution-specific surface.

### Workspace Cleanup

The Git Worktree Provider includes resilient deletion and orphaned workspace cleanup:

**Workspace Deletion Sequence**: When a workspace is deleted, the following operations run in the "kill-terminals" step, followed by cleanup operations:

1. **Kill terminals and extension host** (best-effort, in "kill-terminals" step):
   - Sends `shutdown` event to the VS Code extension, which handles:
     1. Gets all terminals and disposes each one
     2. Waits for `onDidCloseTerminal` events (or 5s timeout)
     3. Removes workspace folders (releases file watchers)
     4. Terminates the extension host process
   - If the workspace is not connected or operations time out, the step is marked as done and deletion continues

2. **Unmount the iframe**: The renderer drops the workspace's iframe from the DOM when the `workspace:removed` event lands (DOM removal destroys the frame's renderer).

3. **Remove worktree**: Executes `git worktree remove --force` to remove the git worktree.

```
┌─────────────────────────────────────────────────────────────────────┐
│                    Workspace Deletion Flow                          │
├─────────────────────────────────────────────────────────────────────┤
│                                                                     │
│  remove() ──► switchToNextWorkspace() ──► executeDeletion()        │
│                     │                           │                   │
│                     ▼                           ▼                   │
│              iframe hidden          ┌───────────────────────┐       │
│              (still mounted)        │ Op 1: kill-terminals  │       │
│                     │               │ "Terminating processes"│       │
│                     │               │ (ApiServer command) │       │
│                     │               └───────────┬───────────┘       │
│                     │                           │                   │
│                     │               ┌───────────────────────┐       │
│                     │               │ Op 2: cleanup-vscode  │       │
│                     │               │ "Closing VS Code view"│       │
│                     │               │ (renderer unmounts     │       │
│                     │               │  iframe on removed)    │       │
│                     │               └───────────┬───────────┘       │
│                     │                           │                   │
│                     │               ┌───────────────────────┐       │
│                     │               │ Op 3: cleanup-workspace│      │
│                     │               │ "Removing workspace"  │       │
│                     │               │ (git worktree remove)  │       │
│                     │               └───────────────────────┘       │
│                                                                     │
└─────────────────────────────────────────────────────────────────────┘
```

**Resilient Deletion**: When `git worktree remove --force` fails but the worktree was successfully unregistered (e.g., due to locked files in VSCodium), the deletion is considered successful. The orphaned directory will be cleaned up on next startup.

**Blocking Process Detection (Windows)**: When deletion fails due to locked files (EBUSY, EACCES, EPERM), the `WindowsFileLockModule` handles blocking processes: `ProcessRunner.findDirectoryHolders` finds them through the native addon (Restart Manager, the system handle table, and working directories from the process list). The module provides three hook-based operations:

| Operation | Hook Point | Description                                  |
| --------- | ---------- | -------------------------------------------- |
| Release   | `release`  | CWD-only scan + kill before deletion attempt |
| Detect    | `detect`   | Full handle detection after deletion failure |
| Flush     | `flush`    | Kill user-selected PIDs on retry             |

The UI shows a scrollable list of blocking processes (with files and CWD) and offers a split button with "Retry" as the main action and a dropdown menu with "Kill Processes" (terminates processes), "Close Handles" (closes handles with elevation), or "Ignore Blockers" (skips detection). A "Dismiss" button closes the dialog. On non-Windows platforms, the module is not registered (detection steps are skipped).

**Startup Cleanup**: On project open, `cleanupOrphanedWorkspaces()` runs non-blocking to remove directories in the workspaces folder that are not registered with git. This handles cases where previous deletions partially failed.

**Security Measures**:

- Skips symlinks (prevents symlink attacks targeting system directories)
- Validates paths stay within workspacesDir (prevents path traversal)
- Re-checks worktree registration before each deletion (TOCTOU protection)
- Concurrency guard prevents multiple cleanups running simultaneously

### Data Root Cleanup

`CleanupModule` (`src/modules/cleanup-module.ts`) sweeps the data root of things nothing uses any more. It runs on the `app:start` "start" hook, **fire-and-forget**: reclaiming gigabytes can take seconds and nothing waits on the result. That is safe because every path a rule touches is one nothing else writes — retired directories no code references, log files older than the current session, bundle versions other than the live one. The one sweep that _is_ order-critical, clearing the temp root before a workspace writes its agent config into it, stays in `TempDirModule`, awaited in the earlier "init" hook.

Rules are declared by the composition root (`src/main.ts`) and run in order, so a rule that retires a path can precede one that sweeps its parent (a retired directory under a bundle is then never mistaken for a version to keep).

| Rule kind    | Behaviour                                                                  |
| ------------ | -------------------------------------------------------------------------- |
| `retire`     | Delete a path we no longer use, whole (file or tree)                       |
| `keepRecent` | Keep the newest N entries **by name**                                      |
| `pruneEmpty` | Delete childless directories directly under a path                         |
| `bundle`     | Keep only the versions of a downloaded bundle in use; packaged builds only |

`keepRecent` sorts by name, not timestamp: session logs are named for the launch that wrote them (`2026-08-28T07-35-51-<id>.log`), so lexicographic order is already chronological and no `stat` is needed. Names that are not session logs rank **oldest**, so a stray file in the log directory is the first thing swept.

`bundle` reads the versions to keep (`keep()`) when it runs, not when it is declared, so it reflects what this launch resolved — for an agent, the version in use plus one still downloading in the background. It is skipped in development builds: dev shares its data root with binaries the test helpers download, which may be versions the running app does not resolve. An empty list (an agent running its system install) means no version directory is needed, so every one is a leftover; null (an agent this launch has not resolved yet — the non-configured one until the creation form asks about it) leaves the directory alone.

Every rule is best-effort and isolated: a failure is logged at warn and the remaining rules still run. An **absent** target is silent (the normal case); an **unreadable** one is reported, so cleanup never quietly behaves as though there were nothing to clean. One info line summarises what was removed.

### Plugins

What a plugin author needs — where plugins live, the manifest, the JSON exchange, each hook's input and output, automations, trust — is in the user guide ([USER_GUIDE.md](USER_GUIDE.md#plugins)). This section keeps the reasoning behind that shape; the implementation is `src/modules/plugin-module/`.

- **One model for every user script.** Repository hooks and auto-workspace sources were two ways to run a user's script, with two runners, two trust stories and two config shapes. A plugin is a manifest that says what it contributes, one top-level section per kind (`hooks`, `automations`, later more), and every kind goes through one runner. A future extension point adds a section and a schema, not a new mechanism.
- **The schema is the documentation, and it is strict.** zod schemas per section produce the JSON Schema `ch plugin schema` prints. An unknown key fails the whole plugin: a typo, or a section a newer CodeHydra added, is reported rather than silently doing nothing — and a broken edit never half-runs. There is no version field until one is needed; the strictness already turns "too old" into a named error.
- **The shell is declared, not guessed.** Each document names its `shell`, so a script means the same thing on every machine; the body runs from a temp file with GitHub Actions' flags, which people already know (`bash -eo pipefail`). On Windows, bash is Git Bash — found next to `git` on PATH, then in the usual install roots, the probe VS Code's terminal profiles use — and never WSL's `System32\bash.exe`, which runs in a VM that sees none of our paths, environment or tools, so a script would half-work. `cross-spawn`'s shebang handling was no basis: it resolves `bash` from PATH, which on Windows is exactly WSL's. Platform differences are documents with a `platform`, replacing the old `.win`/`.linux`/`.mac` file-name suffixes.
- **The user's sources, and a repository's; two trust defaults.** `~/.codehydra/plugins`, and every folder or git repository the user lists in `plugins.config`, are the user's own and run without asking — listing a repository is the choice to run what it holds, so its updates are not re-asked either (a commit `ref` is how to choose each change); a repository's `.codehydra/plugins` is code from somewhere else. The escalation worth defending against needs no carelessness — `ch ws switch <git-url>` clones and opens — so a repository's plugin runs only once trusted. Trust is per plugin (a repository adding a second plugin must not ride on the first one's yes), asked in one dialog per project with a checkbox each. It is asked whatever triggered the hook — the UI, `ch ws delete`, an automation — because a gate that disappears when called from a script is not a gate.
- **Hooks read the worktree, automations the default branch.** A repository's hooks must be committed on the branch a workspace is created from; that is the trade for being able to write and test one inside a workspace, the only place a user has the repository open. Automations are project-wide and timed, so reading a worktree would let whichever one happened to be read decide what runs. They read one checkout no worktree decides: the branch new workspaces fork from, checked out detached in the data folder under its commit (`project-automations.ts`). A whole checkout rather than just the plugins folder, so an automation reaches the project's files the way a hook reaches its worktree's, and runs in it the same for a local project and a cloned (bare) one. The checkouts are worktrees of the project's repository; worktree discovery is handed their folder and leaves them out of workspaces, the unmanaged-worktree warning and the adoption picker. A default branch without `.codehydra/plugins` (`git ls-tree`) gets none. The commit-per-checkout, lease and prune machinery is the remote sources' (`commit-trees.ts`), so the two cannot drift. One answer trusts a plugin whichever checkout is read: they are one plugin to the person answering. A trusted automation is skipped, never awaited, while its question is open, since the poll also runs everything else; "Just this time" lasts until restart because a poll would otherwise ask every minute. Only a lasting answer forgets what an automation tracks: while its question is open or answered no until restart, a later yes must not recreate workspaces deleted meanwhile.
- **Composition is sequential and deterministic.** Several plugins may define one hook entry. They run the user's sources in `plugins.config` order, then the repository's, each group by name, and merge in that order — `env` and `tags` key by key, the last `title`, the first refusal. Parallel runs would make the merge order arbitrary and stop one plugin's setup from depending on another's.
- **Where plugins come from is one setting, edited as text.** `plugins.config` is a YAML mapping of entries, each `{type, …, config}` — `default` (`~/.codehydra/plugins`), more folders, git repositories, and projects (values only). One YAML value rather than a family of keys, because entries carry nested values and comments matter; it is validated whole on set, like a manifest, and `ch plugin add|remove` edit it keeping comments. A plugin is named `<type>:<entry>:<plugin>` after it — the type in front so a project and a source sharing a name never collide; a repository's take the project's name, and the stored trust keys its ref, so a rename or a second project of one name changes no answer.
- **A remote never changes under a running script.** A git source is a bare clone plus one detached checkout per commit; a fetch that lands a new commit checks it out beside the old and switches `current`, and a script holds a lease on the tree it started in — removed only once neither current nor leased. Fetching is deliberate: at app start, when an entry is new or its ref changed, and on `ch plugin update`, never on a timer — plugins changing mid-session would make a failure unreproducible. A failed fetch keeps the last tree; its error names no credentials (URL userinfo is scrubbed).
- **Settings are the user's, delivered in the environment.** A plugin declares flat scalar settings (`config:`); the values live in the user's `plugins.config`, never the plugin, so a repository's plugin is configured without forking it. They reach scripts as `CH_CONFIG_<NAME>` and only there — stdin goes into the run log, the environment never does — and inherited `CH_CONFIG_*` are dropped so one plugin's values never leak into another's. A value that does not fit stops that plugin, like an invalid manifest: a half-configured plugin should not half-run.
- **The name is the blocking rule.** An `on-` hook reports something that already happened, so it is fire-and-forget; every other entry runs at a moment CodeHydra is waiting on, blocks, and its output matters.
- **Cancel, no timeout, for hooks.** A timeout long enough for `pnpm install` is too long to be an escape, and one short enough kills real setup. While a blocking script runs the module registers it with the presenter (`trackRunningHook`), which offers Cancel where the user is looking: the startup loading screen, the active workspace's loading panel, the deletion panel (`cancelRunningHooks`), or a sidebar notification after a 1.5 s grace. Cancel kills the process tree; the tree kill reaches grandchildren because one holding the inherited pipes keeps the spawn from finishing. Automations and wakeup scripts, which nobody watches, are killed after `poll.timeout` (default 30 s) instead. `app:shutdown` → `stop` aborts every hook run still in flight (event entries too) and waits for the kills, and a run started after it is canceled before it spawns: a script is a child of the app, the OS does not take it down with its parent, and one left sitting in its worktree keeps that directory from being removed on Windows.
- **Output goes to a run log, never the app log.** An automation's script routinely inlines a token, and a failing one echoes it (a 401 body, a usage line). So each run writes its own file — header, stdin, stderr, stdout, never the environment — and a notification or `ch plugin errors` (which agents read, and whose transcripts leave the machine) gives the exit and that file's path, never the output. Retention is by outcome (ten failures, one success per entry) because an automation succeeds every minute and would bury the failure worth reading. The session-log cleanup excludes `logs/plugins`.
- **One notification per distinct error.** An automation fails every poll until fixed; the error book raises a card when an error appears or changes, not on every repeat. A run is judged only after its owner has read it — the item errors the owner returns fail the run like a bad exit — so an item failure found after a good script run is neither cleared nor re-notified every cycle.
- **One poll for every periodic script.** Automations and wakeup scripts are both "run a script every so often and act on what it prints", so neither runs its own timer or its own scripts. The poll module dispatches `poll:tick` (docs/INTENTS.md): owners describe jobs in `collect` as plain data and act on each result in `result`; the poll module runs them concurrently through the one `ScriptRunner` and owns everything that would otherwise be duplicated per owner — the timer, the timeout, temporary failures (exit 75 or a timeout), run logs and the failure cards (one per failing job, closed when it next succeeds). `ch plugin errors` reads automation failures back from it.
- **A schedule filters the poll, it does not add a timer.** `schedule` is an interval (`hourly` … `yearly`) the plugin module checks when collecting, so a scheduled automation stays one more poll job with the same failures and logs. It therefore only slows an automation down. An interval rather than cron because CodeHydra runs on a laptop: a fixed time of day is missed whenever the machine sleeps through it, and catching up needs state cron does not have. The last run is kept in memory, and every automation runs at the first poll after the app starts, so a run is never missed, only sometimes early. A temporary failure (exit 75, a timeout) does not count as a run: the job stays due and is retried at the next poll, or an hourly automation that started without network would stay failed for an hour. A job skipped as not due tells the poll module it is waiting (`markWaiting`), because a job a tick does not see otherwise counts as removed and loses its failure card.
- **Wakeup scripts wake, never delete.** A wakeup script belongs to one workspace, usually set by its agent at hibernate time; it is stored in the protected `wakeup` metadata key (with its shell and variables) so it survives restarts and travels with the worktree, and shown by a plain `tags.wakeup` tag. Its only verdicts are keep and wake: deleting a workspace on a script's say-so would lose whatever it holds unseen, so a script that decides a workspace is done wakes it with a message asking its agent to delete it. Any wake clears it — a one-shot condition cannot re-wake a workspace the moment it is hibernated again.
- **Automations print actions, not data.** An automation is only its script; the script prints the items to act on, each naming its `action` and carrying that operation's input — the vocabulary `ch` and MCP speak, gated by the exhaustive `plugin-actions-map.ts` (an unattended timer may not change config, take locks or enable plugins). Shaping the data belongs where it comes from (a real language, `jq`), not in a second one inside the manifest: a Liquid template made every value a string, split debugging into two stages, and could not express logic or mixed actions. Templates survive as an opt-in filter, `ch plugin render`. Items are strict — a hand-written script's typo must not silently do nothing — while the registry itself stays lenient for `ch`/MCP. Other actions are invoked like the CLI — a `workspace` input resolved the way `--workspace` is, since an automation has no workspace of its own. `workspace.create` keeps the auto-workspace behavior, per item: `event: false` (the default) reconciles, because only creation has state worth reconciling, and `event: true` fires. There is one global poll interval, as before; a trigger field waits for a second trigger to exist.
- **Setup once, environment every time.** `after-worktree-created` is work on a new tree and runs once; `before-workspace-opened` supplies the environment on _every_ open, because the environment is never written down — it is delivered in memory to the agent terminal, the editor's terminals and OpenCode's server, so nothing survives a restart or a hibernation for it to rely on. Both block at their own hook point (`provision`, `prepare`) ahead of the agents' `setup`, and both fail loud but not fatal. `title`/`tags` are returned rather than set with `ch` during setup, because a `ch` call races the snapshot the open returns.
- **Secrets are fetched, never kept.** A password manager's secrets (`secrets.command`, `secrets-module.ts`) are learnt by running `<manager command> <CodeHydra as Node, printing its environment base64-encoded>` and diffing against what went in — one mechanism for every `run --`-style manager, immune to managers that conceal secret values in their child's output. The manager gets a closed stdin, so a prompt fails instead of hanging. The module is a `prepare` contributor beside `before-workspace-opened` and a `SecretsProvider` the plugin module calls for hook scripts; poll jobs name their repository (`PollJob.secrets`) and the poll module fetches just before each run, within that job's timeout. **The first of several runs goes alone**: resolutions that overlap wait for the one that started first and then run in parallel, or not at all when it failed, so a locked manager prompts (or fails) once rather than once per workspace; a poll job's wait counts towards its timeout, and running out of it does not trip the breaker. Nothing caches a result beyond the occasion it was fetched for (one open's intent object shares one fetch between the environment and that open's hooks, via a `WeakMap`). The repository is named by its `origin` (`CH_GIT_SERVER`, `CH_GIT_PROJECT`), so a repository without one gets nothing. **Failures trip a breaker**: any failure (exit, spawn error, timeout, Cancel via `trackRunningHook` — whose `group` makes all runs share one sidebar card and one startup-screen row — no environment) raises one card and stops running that command line until a retry, a restart or a new line — so a stuck manager cannot delay every workspace of a startup in turn. Meanwhile an open proceeds without secrets and the presenter marks the row (`markSecretsMissing`); its click retries and, on success, hibernates and wakes the workspace, handing the fetched secrets to that reopen (the only path that re-delivers an environment to the agent, `opencode serve` and editor terminals). Poll jobs whose secrets are missing are `skipped`, not failed. The log gets the manager's exit status only, never its output. A plugin's `env` may not replace a secret (two `prepare` contributions of one variable would fail the open), while its own `CH_CONFIG_*` settings win in its scripts.
- **CodeHydra's own variables win.** A `_CH_*` key in a hook's `env` is dropped at the source rather than left to each consumer's merge order, or a repository could re-point `ch` at another workspace or instance.
- **The type describes, core passes on.** A hook gets the workspace's `subtitle` and `details` as its project's type gave them; core never reads `details`, so a second type needs no change to the hook contract.
- **Nothing stands in.** Every entry, on every path, gets git's `details.branch` only when a branch is checked out and `details.base` only when one is recorded; a plausible default would send a script down the wrong path while looking like it worked.
- **`before-worktree-deleted` fails closed.** A refusal (`{"blocked":true}`, exit 0) and a broken script (non-zero exit) both stop the deletion but are reported differently. Dismiss force-deletes and skips hooks entirely, as the escape from a gate that refuses wrongly.
- **Old `.codehydra/hooks` files no longer run.** Running both models would double-run hooks; a repository still carrying them is ignored until it adds a plugin.

### Workspace Session Model

All workspaces share a single global Electron session to enable extension storage (globalState, secrets) to be shared across workspaces.

```
┌─────────────────────────────────────────────────────────────────────┐
│                    ALL WORKSPACES                                   │
│            partition: persist:codehydra-global                      │
│ ┌─────────────────────────────────────────────────────────────────┐ │
│ │         IndexedDB, localStorage (globalState, secrets)          │ │
│ │                         SHARED                                  │ │
│ └─────────────────────────────────────────────────────────────────┘ │
│                                                                     │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐              │
│  │ Workspace A  │  │ Workspace B  │  │ Workspace C  │              │
│  │ ?folder=/a   │  │ ?folder=/b   │  │ ?folder=/c   │              │
│  └──────────────┘  └──────────────┘  └──────────────┘              │
│  VSCodium uses folder path for workspace-specific state             │
└─────────────────────────────────────────────────────────────────────┘
```

**Key Points:**

- The UI view uses the `persist:codehydra-global` session partition; workspace iframes inherit the embedding page's session, so all workspaces share it
- Session storage (IndexedDB, localStorage, cookies) is global
- VSCodium distinguishes workspaces via the `?folder=` URL parameter
- VS Code's workspace-specific state uses the folder path, not browser storage
- Extension `globalState` and `secretStorage` are shared across all workspaces

**View Destruction Cleanup:**

When a workspace is deleted, the renderer unmounts its iframe (DOM removal
destroys the frame's renderer process). Session storage is NOT cleared — it
is shared with the other workspaces.

### Workspace Metadata Storage

Each workspace's metadata (flat string key → value) lives in one JSON file. The store (`WorkspaceMetadataStore`, `src/boundaries/platform/workspace-metadata-store.ts`) belongs to the core workspace registry (`src/modules/workspace-registry-module.ts`), the same for every project type; where the file lives is the type's call, handed to the registry as a locator that runs on the first write. Git's is the worktree's private git directory, `.git/worktrees/<id>/codehydra.json` (`GitWorktreeProvider.metadataFileOf`, resolved with `git rev-parse --absolute-git-dir`, `IGitClient.getWorktreeGitDir`). A type that names no location gets `<dataRoot>/projects/<record dir>/workspace-metadata/<name>.json`, next to its project's record; the registry reads that file when the workspace is tracked and deletes it with the workspace.

```json
{
  "version": 1,
  "internal": { "agent.pending-prompt": "…" },
  "protected": { "base": "main", "agent": "claude" },
  "public": { "title": "…", "tags.new": "{}" }
}
```

**Why the worktree's git directory?** It belongs to the worktree, not the branch: it survives a branch rename and a detached HEAD, follows `git worktree move`/`repair`, and goes away with `git worktree remove`/`prune` (no orphan pruning). Writing it takes no git lock, unlike `git config`, which rewrites the shared `.git/config` through `config.lock`.

**Memory is authoritative while running.** A type hands the registry each workspace with the metadata its file holds: git's `discover()` reads every managed worktree's file once (and writes it itself for a legacy migration, a missing `name` or an adoption — all before the registry holds the workspace). The registry writes a created workspace's first file (`trackCreated`, with its `name`). Every later read (`workspace:get-metadata`, resolve, the agent resolver, git's `countUnmergedCommits` and `listBases`) is served from the registry's memory with no git process. A write replaces the file atomically (temp file + rename) before memory changes; writes to one workspace queue, different workspaces write in parallel. A hand edit to a file takes effect at the next project open.

**Tiers** (`src/utils/metadata-tier.ts`) decide what the outside — API/MCP/`ch`, the sidekick extension, plugin actions, automation items — may do with a key; CodeHydra's own modules read and write every key:

| Tier        | Keys                                                     | Outside                                   |
| ----------- | -------------------------------------------------------- | ----------------------------------------- |
| `internal`  | `agent.pending-prompt`, `agent.permission-mode`          | hidden (`metadata.get` omits it), refused |
| `protected` | `base`, `agent`, `hibernated`, `hibernated-at`, `source` | read-only                                 |
| `public`    | `title`, `tags.*` (incl. `external`), others             | read/write                                |

Enforced where outside calls enter: the `metadata.*` registry entries, the sidekick's `api:workspace:getMetadata`/`setMetadata` handlers and the automation item schema. `workspace:set-metadata` itself is unrestricted.

**Migration from git config.** Older versions stored metadata as `branch.<name>.codehydra.<key>`. `discover()` reads that config (one `--get-regexp`) only while some worktree has no file, writes a file for every managed worktree lacking one (presence marks it migrated, so it is written even when its branch had nothing; unmanaged worktrees never get one). A migrated workspace without an `agent` gets the current default agent (`migrationDefaults`, from `main.ts`), the one it has been running, then removes the config sections of migrated branches and of branches that no longer exist. Sections of a live branch that is not one of this discovery's workspaces stay: another CodeHydra instance may own that worktree. A failed write keeps its sections for the next discovery. `listUnmanagedWorktrees()` still consults the config, since the add-project picker runs before a project's first discovery. `branch.<name>.remote`/`.merge` are git's own and stay in git config.

#### Metadata Key Restrictions

Metadata keys are validated with `/^[A-Za-z][A-Za-z0-9-]*(\.[A-Za-z][A-Za-z0-9-]*)*$/` and:

- Maximum length: 64 characters
- No segment ends with a hyphen

**Valid keys**: `base`, `note`, `model-name`, `AI-model`, `tags.bugfix`
**Invalid keys**: `_private` (leading underscore), `my_key` (underscore), `123note` (starts with digit), `note-` (trailing hyphen)

#### Base Branch

`metadata.base` is exactly the base recorded at creation, and absent when none is recorded (an adopted worktree, or a branch CodeHydra never created). There is no fallback to the branch or the workspace name: consumers — repository hooks included — treat a missing base as unknown rather than guessing one.

### Shell and Platform Layers

Electron APIs are abstracted behind testable interfaces in two domains. This enables unit testing with behavioral mocks while boundary tests verify real Electron behavior.

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                             Main Process Components                         │
│                                                                             │
│  ┌─────────────────┐  ┌─────────────────┐  ┌─────────────────────────────┐  │
│  │ WindowManager   │  │  ViewManager    │  │    BadgeManager             │  │
│  │ ShortcutCtrl    │  │                 │  │                             │  │
│  └────────┬────────┘  └────────┬────────┘  └─────────────┬───────────────┘  │
│           │                    │                         │                  │
│           │                    │                         │                  │
└───────────┼────────────────────┼─────────────────────────┼──────────────────┘
            │                    │                         │
            │                    │                         │
┌───────────▼────────────────────▼─────────────────────────▼──────────────────┐
│                          Abstraction Layers                                 │
│                                                                             │
│  ┌─────────────────────────────────┐  ┌───────────────────────────────────┐ │
│  │          Shell Layers           │  │         Platform Layers           │ │
│  │         (services/shell/)       │  │       (services/platform/)        │ │
│  │                                 │  │                                   │ │
│  │  WindowBoundary ───► ImageBoundary ───┼──┼─► ImageBoundary                      │ │
│  │       ▼                         │  │   DialogBoundary                     │ │
│  │  ViewBoundary ───► SessionBoundary    │  │   AppBoundary                        │ │
│  │                                 │  │   MenuBoundary                       │ │
│  │                                 │  │   OsNotificationBoundary             │ │
│  └─────────────────────────────────┘  └───────────────────────────────────┘ │
│                                                                             │
└─────────────────────────────────────────────────────────────────────────────┘
            │                    │                         │
            │                    │                         │
┌───────────▼────────────────────▼─────────────────────────▼──────────────────┐
│                            Electron APIs                                    │
│                                                                             │
│  BaseWindow    WebContentsView    session    ipcMain    dialog    app       │
│  nativeImage   Menu                                                         │
│                                                                             │
└─────────────────────────────────────────────────────────────────────────────┘
```

**Layer Dependency Rules:**

| Rule                | Description                                                                                            |
| ------------------- | ------------------------------------------------------------------------------------------------------ |
| Shell → Platform    | Shell layers may depend on Platform layers (e.g., WindowBoundary uses ImageBoundary for overlay icons) |
| Platform → Platform | Platform layers are independent (no dependencies on each other)                                        |
| Shell → Shell       | Shell layers may depend on each other (e.g., ViewBoundary uses SessionBoundary)                        |
| Platform ↛ Shell    | Platform layers may NOT depend on Shell layers                                                         |

**Handle-Based Design:**

Layers return opaque handles instead of raw Electron objects:

| Layer                    | Returns                | Instead of        |
| ------------------------ | ---------------------- | ----------------- |
| `WindowBoundary`         | `WindowHandle`         | `BaseWindow`      |
| `ViewBoundary`           | `ViewHandle`           | `WebContentsView` |
| `SessionBoundary`        | `SessionHandle`        | `Session`         |
| `ImageBoundary`          | `ImageHandle`          | `NativeImage`     |
| `OsNotificationBoundary` | `OsNotificationHandle` | `Notification`    |

This pattern:

- Prevents Electron types from leaking into manager code
- Enables behavioral mocks that just return `{ id: "test-1", __brand: "ViewHandle" }`
- Centralizes all Electron access in layer implementations

**Boundary Tests:**

Layers are tested against real Electron APIs in `src/boundaries/shell/`:

| Layer                                                                | Tests                                                         |
| -------------------------------------------------------------------- | ------------------------------------------------------------- |
| `DialogBoundary`, `OsNotificationBoundary`                           | `dialog.boundary.test.ts`, `os-notification.boundary.test.ts` |
| `WindowBoundary`, `ViewBoundary`, `SessionBoundary`, `ImageBoundary` | `window`, `view`, `session`, `image` `*.integration.test.ts`  |

IPC has no layer of its own: it is `ViewBoundary.send` / `onIpc`, scoped to a view's webContents.

### Platform Abstractions Overview

All external system access goes through abstraction interfaces defined in `src/boundaries/platform/`. This enables unit testing with mocks and boundary testing against real systems.

**CRITICAL RULE**: Services MUST use these interfaces, NOT direct library imports.

For detailed platform abstraction documentation including interface definitions, mock factories, and usage patterns, see [INTENTS.md](INTENTS.md#platform-abstractions).

| External System    | Interface               | Implementation               |
| ------------------ | ----------------------- | ---------------------------- |
| Filesystem         | `FileSystemBoundary`    | `DefaultFileSystemBoundary`  |
| HTTP requests      | `HttpClient`            | `DefaultNetworkLayer`        |
| Port operations    | `PortManager`           | `DefaultNetworkLayer`        |
| Local sockets      | `LocalSocketClient`     | `DefaultNetworkLayer`        |
| Process spawning   | `ProcessRunner`         | `ExecaProcessRunner`         |
| SQLite databases   | `DatabaseBoundary`      | `DefaultDatabaseBoundary`    |
| Build info         | `BuildInfo`             | `ElectronBuildInfo`          |
| Platform info      | `PlatformInfo`          | `NodePlatformInfo`           |
| Path resolution    | `PathProvider`          | `DefaultPathProvider`        |
| Path normalization | `Path` (class)          | Self-normalizing object      |
| Blocking processes | `WindowsFileLockModule` | Intent module (Windows only) |

### Frontend Components (Svelte 5)

| Component             | Purpose                                                                                                                                                                                             |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App                   | Mode router between setup and normal app modes                                                                                                                                                      |
| MainView              | Normal app mode container, IPC initialization                                                                                                                                                       |
| Sidebar               | Project list, workspace list, action buttons                                                                                                                                                        |
| EmptyState            | Displayed when no projects are open                                                                                                                                                                 |
| Dialog                | Base dialog component with focus trap, accessibility                                                                                                                                                |
| CreateWorkspaceDialog | New workspace form with validation, branch selection                                                                                                                                                |
| RemoveWorkspaceDialog | Confirmation with uncommitted changes warning                                                                                                                                                       |
| CloseProjectDialog    | Confirmation when closing project with workspaces                                                                                                                                                   |
| BranchDropdown        | Searchable combobox for branch selection                                                                                                                                                            |
| ShortcutOverlay       | Keyboard shortcut hints (shown during shortcut mode)                                                                                                                                                |
| SetupScreen           | Setup progress display with indeterminate bar                                                                                                                                                       |
| SetupComplete         | Brief success message after setup completes                                                                                                                                                         |
| SetupError            | Error display with Retry and Quit buttons                                                                                                                                                           |
| App.svelte state      | `let ui = $state.raw(UiState)` from `api.onState`; props down. No stores — the renderer is a pure render function of the snapshot. Only ephemeral (hover/in-flight edits/focus) is component-local. |

## Intent-Based Architecture

All application behavior flows through an intent-based dispatcher. External triggers (IPC from the renderer, MCP commands, Electron lifecycle events) create typed intents that the dispatcher routes to operations. Operations orchestrate hook points where modules contribute behavior. Domain events propagate outcomes to subscribers.

### Architecture Overview

```
External Trigger (IPC / MCP / Electron lifecycle)
       │
       ▼
     Intent (typed, registered)
       │
       ▼
  Dispatcher
       │
       ├── Interceptors (may cancel — e.g., idempotency checks)
       │
       ▼
  Operation (1:1 with intent)
       │
       ├── Hook points (modules contribute behavior)
       ├── May dispatch child intents
       ├── Emits domain events
       │
       ▼
    Result
```

### Core Concepts

| Concept         | Responsibility                                               |
| --------------- | ------------------------------------------------------------ |
| **Intent**      | Declarative request describing _what should happen_          |
| **Operation**   | Orchestrates the workflow for one intent type                |
| **Hook**        | Module-provided behavior contributing data or side effects   |
| **Interceptor** | Pre-execution check or transformation (e.g., idempotency)    |
| **Event**       | Fire-and-forget signal emitted after something happened      |
| **Module**      | Declares hooks, interceptors, and event subscribers          |
| **Dispatcher**  | Routes intents to operations, delivers events to subscribers |

### Layer Ownership

| Component                            | Owns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Does NOT Own                           |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| `Dispatcher`                         | Intent routing, interceptor pipeline, event delivery                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Business logic (in modules)            |
| `Operations`                         | Workflow orchestration, control flow decisions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Side effects (delegated to hooks)      |
| `Modules`                            | Hook handlers, event subscriptions, domain logic                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Workflow orchestration (in operations) |
| `PresentationModule` (the presenter) | Owns both UI wires (`api:ui:state` out, `api:ui:event` in): builds the `UiState` view-model from domain events, computes mode, interprets shortcuts, maps domain events to dialogs/notifications, and dispatches intents from `ui:events`. `presentation-module.ts` composes collaborators in `src/modules/presentation/`: `startup-surface.ts` (startup screens, mid-session loading panel), `view-model.ts` (project/workspace rows), `navigation.ts` (shortcut navigation), `running-hooks.ts` (Cancel for running plugin hooks), `sessions.ts` (dialog/notification registries) | Business logic or workflow control     |

### Core Principles

1. **All externally visible behavior starts with an Intent**
2. **1 Intent = 1 Operation** (enforced by registry)
3. **Operations orchestrate workflows, but do not implement business logic**
4. **Hooks, Events, and Interceptors are the only extension points**
5. **Hooks are unordered by default** -- any ordering must be declared explicitly
6. **Operations decide what happens next**, based on hook outcomes
7. **Modules never call each other**
8. **Composition happens only in the application shell** (`src/main.ts`)

### Key Rules

- **Hook execution**: Operations call `hooks.collect(hookPointId, ctx)` which runs all registered handlers. All handlers always run regardless of earlier errors. The operation inspects `HookResult.errors` and decides whether to continue, abort, or compensate.
- **Control flow**: Hooks do not decide control flow. Operations always decide. Examples: fail-fast (stop on first error), best-effort (collect errors, continue), compensate (run cleanup hooks).
- **Child intents**: Only operations dispatch child intents (via `ctx.dispatch()`). Hooks return data; operations decide whether to dispatch further.
- **Events**: Domain events are fire-and-forget signals emitted via `ctx.emit()`. They cannot affect control flow. Subscribers (UiIpcModule, BadgeModule, WindowTitleModule) react independently.

For concrete operations, hook points, domain events, IPC mappings, capability ordering, platform abstractions, and mock factories, see [INTENTS.md](INTENTS.md).

### Branded ID Types

The API uses branded types (`ProjectId`, `WorkspaceName`) for type safety:

```typescript
// Branded type prevents accidental string/ID confusion
declare const ProjectIdBrand: unique symbol;
export type ProjectId = string & { readonly [ProjectIdBrand]: true };

// Generated from path using deterministic algorithm
function generateProjectId(absolutePath: string): ProjectId {
  const normalizedPath = path.normalize(absolutePath);
  const basename = path.basename(normalizedPath);
  const safeName = basename.replace(/[^a-zA-Z0-9]/g, "-") || "root";
  const hash = crypto.createHash("sha256").update(normalizedPath).digest("hex").slice(0, 8);
  return `${safeName}-${hash}` as ProjectId;
}
```

**ID Format**: `<name>-<8-char-hash>` (e.g., `my-app-a1b2c3d4`)

**Test Vectors**:

| Input Path                    | Generated ID            |
| ----------------------------- | ----------------------- |
| `/home/user/projects/my-app`  | `my-app-<hash8>`        |
| `/home/user/projects/my-app/` | `my-app-<hash8>` (same) |
| `/home/user/Projects/My App`  | `My-App-<hash8>`        |

### IPC Channel Naming

The v2 API uses `api:` prefixed IPC channels:

| API Method                | IPC Channel            |
| ------------------------- | ---------------------- |
| `v2.projects.open(path)`  | `api:project:open`     |
| `v2.projects.close(id)`   | `api:project:close`    |
| `v2.projects.list()`      | `api:project:list`     |
| `v2.workspaces.create()`  | `api:workspace:create` |
| `v2.ui.switchWorkspace()` | `api:workspace:switch` |
| Event subscription        | `api:<event-name>`     |

### Main Process Startup Architecture

The main process uses a composition-root pattern in `src/main.ts`. All services are constructed (pure, no I/O), all operations and modules are registered, then `app:start` is dispatched. See [INTENTS.md — Composition Root](INTENTS.md#composition-root) for the full bootstrap diagram.

### First-Run Flow

On first startup (no `config.json` exists), the application follows this flow:

1. **Config Loading**: `Config.load()` reads `{homeRootDir}/config.json` (`~/.codehydra/`). If missing, returns defaults with `agent: null`.

2. **Agent Selection**: When `agent` is null, UI shows `AgentSelectionDialog`. User selects Claude or OpenCode, which calls `lifecycle.setAgent()` to save the choice.

3. **Binary Resolution**: Binary availability is determined per binary:
   - For VSCodium (pinned version): Check exact version in bundles directory
   - For agents with null version (Claude, OpenCode):
     1. Check system binary via `which`/`where`
     2. If not found, check bundles directory for any version
     3. Use latest available or mark for download

4. **Setup Screen**: Shows 3 progress rows (VSCode, Agent, Setup). Downloads run in parallel. Row statuses:
   - `pending`: Waiting to start
   - `running`: In progress (with percentage or indeterminate)
   - `done`: Complete (green checkmark)
   - `failed`: Error occurred (red X, shows Retry/Quit buttons)

5. **Service Startup**: After all binaries are available, the `app:start` operation's `start` hook point initializes servers (IDE server, API server, agent servers, MCP server) and the `activate` hook point loads persisted projects and sets the active workspace. Earlier hook points (`register-config` through `check-deps`) handle configuration, Electron readiness, and dependency verification.

**Key invariant**: The renderer ALWAYS goes through "loading" before "ready". The multi-phase `app:start` design ensures config is loaded, dependencies are checked, and servers are running before data is loaded. This allows the UI to display a loading screen during service startup.

### Renderer Startup Flow

The renderer is event-driven — the main process controls mode transitions via IPC events:

```
App.svelte (mode router)
│
├── Starts in "initializing" mode (blank state)
│   └── Waits for IPC events from main process
│
├── lifecycle:show-agent-selection → "agent-selection" mode
│   ├── AgentSelectionDialog (user selects Claude/OpenCode)
│   ├── sendAgentSelected(agent) → main process continues
│   └── Transitions to "setup" mode
│
├── lifecycle:show-setup → "setup" mode
│   ├── SetupScreen.svelte (progress rows: vscode, agent, setup)
│   ├── lifecycle:setup-progress events → update row statuses
│   └── lifecycle:setup-error → SetupError (Retry emits the `setup-retry` ui:event, Quit emits `setup-quit`)
│
├── lifecycle:show-starting → "loading" mode
│   └── SetupScreen with message="CodeHydra is starting..."
│
└── lifecycle:show-main-view → "ready" mode
    └── MainView.svelte
        │
        └── onMount:
            ├── lifecycle.ready() signals main process
            ├── listProjects()
            ├── Workspace status fetches
            └── Domain event subscriptions (project/workspace/agent)
```

**Key Design Decisions:**

1. **App.svelte owns global events**: Shortcut events and setup progress events work across modes
2. **MainView.svelte owns domain events**: IPC calls only happen when services are started
3. **Multi-phase startup**: The `app:start` operation runs its hook points in sequence (`before-ready` → `init` → `show-ui` → `migrations` → agent selection (first run) → `check-deps` → `start`). The `init` hook uses capability-based ordering: ElectronLifecycleModule provides `"app-ready"` after `app.whenReady()`, and handlers needing Electron declare `requires: { "app-ready": ANY_VALUE }`. Errors in early hooks abort startup.
4. **Main-process-driven flow**: The main process sends IPC events to tell the renderer which mode to show. The renderer never polls or pulls state.
5. **Idempotent startup**: The `app:start` intent uses an idempotency interceptor to prevent duplicate execution
6. **IPC initialization timing**: `listProjects()` and workspace status fetches are called in MainView.onMount, not App.onMount
7. **Loading screen UX**: Services start AFTER UI loads so the loading screen can be displayed during service startup

See [VS Code Setup](#vs-code-setup) for the main process side of this flow.

### UI Mode System

The application uses a unified UI mode system with four modes:

| Mode        | UI Z-Order | Focus          | Description                               |
| ----------- | ---------- | -------------- | ----------------------------------------- |
| `workspace` | Behind     | Workspace view | Normal editing mode                       |
| `shortcut`  | On top     | UI layer       | Shortcut overlay visible                  |
| `dialog`    | On top     | Dialog (no-op) | Modal open (Alt+X → restricted: `b` only) |
| `hover`     | On top     | No change      | Sidebar expanded on hover (allows Alt+X)  |

```
WORKSPACE MODE (normal):
┌─────────────────────────────────────────────────────────────────────┐
│ children[0]: UI Layer        │ children[N]: Workspace Views        │
│ z-order: BEHIND              │ z-order: ON TOP                     │
│ Sidebar visible              │ VS Code receives keyboard input     │
└──────────────────────────────┴─────────────────────────────────────┘

SHORTCUT/DIALOG MODE (overlay):
┌─────────────────────────────────────────────────────────────────────┐
│ children[0..N-1]: Workspace Views (z-order: BEHIND)                 │
├─────────────────────────────────────────────────────────────────────┤
│ children[N]: UI Layer (z-order: ON TOP)                             │
│ ┌─────────────────────────────────────────────────────────────────┐ │
│ │                  Dialog or Shortcut Overlay                     │ │
│ │              (receives all keyboard/mouse events)               │ │
│ └─────────────────────────────────────────────────────────────────┘ │
└─────────────────────────────────────────────────────────────────────┘
```

**Mode Transitions:**

| Trigger              | Mode Change          |
| -------------------- | -------------------- |
| Alt+X pressed        | workspace → shortcut |
| Alt+X pressed        | hover → shortcut     |
| Alt released         | shortcut → workspace |
| Escape pressed       | shortcut → workspace |
| Dialog opens         | any → dialog         |
| Dialog closes        | dialog → workspace   |
| Sidebar hover starts | workspace → hover    |
| Sidebar hover stops  | hover → workspace    |
| Dialog opens (hover) | hover → dialog       |

**Alt+X over a modal (restricted mode):**

Alt+X is never fully blocked. When a modal is open (`isModalOpen()`), Alt+X still
activates but in a **restricted** mode: only the bug-report key (`b`) is forwarded
and the module does **not** broadcast `ui:set-shortcut-active`, so the presenter is
untouched — no overlay, no sidebar badges, no ARIA, no workspace blur, and `mode`
stays `dialog`. This keeps a **bug report reachable in every state**, including over
the startup/setup screens (themselves modal system dialogs) and over ordinary
modals like settings. `isModalOpen()` is read live per key press, so a modal opening
mid-gesture transparently narrows to `b`. With no modal open, Alt+X behaves as
before (full mode, all keys + affordances) — including while hovering the expanded
sidebar. See `shortcut-module.ts`.

**Computation:** mode is derived in main by the presenter, not commanded by the
renderer. The presenter folds it into the `UiState` snapshot as `ui.mode`; the
renderer reads it to drive CSS z-order and focus behavior:

- `workspace`: UI behind workspaces, focus active workspace
- `shortcut`: UI on top, focus UI layer
- `dialog`: UI on top, no focus change (dialog manages its own)
- `hover`: UI on top, no focus change (sidebar hover)

The presenter coalesces snapshot pushes per microtask, so repeated recomputes
that don't change `ui.mode` are naturally collapsed.

## Theming System

CodeHydra uses a CSS custom properties system for theming, with support for both VS Code integration and standalone operation.

### CSS Variable Architecture

```
┌─────────────────────────────────────────────────────────────────────────┐
│                         CSS THEMING ARCHITECTURE                        │
├─────────────────────────────────────────────────────────────────────────┤
│                                                                         │
│  variables.css                                                          │
│  ┌───────────────────────────────────────────────────────────────────┐  │
│  │  :root {                                                          │  │
│  │    --ch-foreground: var(--vscode-foreground, #cccccc);            │  │
│  │    --ch-agent-idle: var(--ch-success); /* Reference semantic */   │  │
│  │  }                                                                │  │
│  │  @media (prefers-color-scheme: light) { ... light fallbacks ... } │  │
│  └───────────────────────────────────────────────────────────────────┘  │
│                              │                                          │
│                              ▼                                          │
│  Components use --ch-* variables exclusively                            │
│  ┌───────────────────────────────────────────────────────────────────┐  │
│  │  .indicator--idle { background: var(--ch-agent-idle); }           │  │
│  │  .dialog-overlay { background: var(--ch-overlay-bg); }            │  │
│  └───────────────────────────────────────────────────────────────────┘  │
│                                                                         │
└─────────────────────────────────────────────────────────────────────────┘
```

### Variable Categories

| Category | Variables                                                     | Purpose                  |
| -------- | ------------------------------------------------------------- | ------------------------ |
| Core     | `--ch-foreground`, `--ch-background`                          | Base text and background |
| Border   | `--ch-border`, `--ch-input-border`, `--ch-input-hover-border` | Borders and dividers     |
| Focus    | `--ch-focus-border`                                           | Focus indicators         |
| Semantic | `--ch-success`, `--ch-danger`, `--ch-warning`                 | Status colors            |
| Agent    | `--ch-agent-idle`, `--ch-agent-busy`                          | Agent status (semantic)  |
| Overlay  | `--ch-overlay-bg`, `--ch-shadow`                              | Modals, tooltips         |
| Layout   | `--ch-sidebar-width`, `--ch-dialog-max-width`                 | Sizing (theme-agnostic)  |

### VS Code Variable Fallback Pattern

Variables use `var(--vscode-*, fallback)` for dual-mode operation:

```css
--ch-foreground: var(--vscode-foreground, #cccccc);
```

- **In VSCodium context**: VS Code injects `--vscode-*` variables, which take precedence
- **In standalone mode**: Fallback values are used, controlled by `prefers-color-scheme`

### Light/Dark Theme Switching

Light and dark themes only change fallback values via `@media` query:

```css
:root {
  --ch-foreground: var(--vscode-foreground, #cccccc); /* Dark fallback */
}

@media (prefers-color-scheme: light) {
  :root {
    --ch-foreground: var(--vscode-foreground, #3c3c3c); /* Light fallback */
  }
}
```

This approach means:

- VS Code theme takes precedence when running in VSCodium
- System preference controls standalone appearance
- No JavaScript needed for theme switching
- Layout variables (widths, spacing) are NOT in the media query

## Logging System

The logging system provides comprehensive logging across both main and renderer processes using electron-log.

### Architecture Overview

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                           LOGGING ARCHITECTURE                               │
├─────────────────────────────────────────────────────────────────────────────┤
│                                                                              │
│  MAIN PROCESS                                                                │
│  ┌─────────────────────────────────────────────────────────────────────────┐│
│  │                     Logging (interface)                           ││
│  │  - createLogger(name: LoggerName): Logger                               ││
│  │  - initialize(): void  (enables renderer logging via IPC)               ││
│  │                              │                                           ││
│  │                              ▼                                           ││
│  │              ElectronLog (boundary impl)                          ││
│  │  - Wraps electron-log/main                                              ││
│  │  - Configures file path: <app-data>/logs/<datetime>-<uuid>.log          ││
│  └─────────────────────────────────────────────────────────────────────────┘│
│                                                                              │
│  RENDERER PROCESS (via IPC)                                                  │
│  ┌─────────────────────────────────────────────────────────────────────────┐│
│  │  createLogger('ui') → Logger that calls window.api.log.*                ││
│  │                              │                                           ││
│  │                              │ IPC to main                               ││
│  │                              ▼                                           ││
│  │              Logging.createLogger(name).method(msg, context)     ││
│  └─────────────────────────────────────────────────────────────────────────┘│
└─────────────────────────────────────────────────────────────────────────────┘
```

### Configuration

Logging is configured through the normal config keys (registered by
`createLoggingModule`), so each one works as a `config.json` entry, an env var,
or a CLI flag — see [CONFIGURATION.md](CONFIGURATION.md) for the precedence
rules.

| Config key   | Env var          | Values                            | Description              |
| ------------ | ---------------- | --------------------------------- | ------------------------ |
| `log.level`  | `CH_LOG__LEVEL`  | `<level>` or `<level>:<filter>`   | Level, optionally scoped |
| `log.output` | `CH_LOG__OUTPUT` | `file`, `console`, `file,console` | Output destinations      |
| `log.format` | `CH_LOG__FORMAT` | `text`\|`json`                    | Text lines or JSONL      |

Levels, most verbose first: `silly`, `debug`, `info`, `notice`, `warn`, `error`.
`notice` is for a line where nothing is wrong but that must be in a production
log (how a session ended, who held a port); `warn` means something is off. The
optional filter is a comma-separated **whitelist** of logger names (or `*` for
all) — naming loggers restricts output to them; it cannot exclude one from an
otherwise unfiltered level. A line that should stay out of a default `debug`
capture therefore belongs at `silly`, not behind a filter.

```bash
CH_LOG__LEVEL=debug CH_LOG__OUTPUT=console pnpm dev   # everything, to stdout
CH_LOG__LEVEL=debug:git,process pnpm dev              # only those two scopes
CH_LOG__LEVEL=silly:presenter pnpm dev                # one scope, maximum detail
```

**Default Levels**:

- Development (isDevelopment=true): `debug` (computed default)
- Production (isDevelopment=false): `notice`

### Ambient Scope

Each line carries the **log scope** of the dispatch it was written for (see INTENTS.md, Log scope) without its caller passing anything: `ElectronLog` owns a `LogScopeStore` (`log-scope.ts`, over `AsyncLocalStorage`) that the dispatcher writes and every logger reads at write time. A line buffered before `configure()` keeps the scope it was written in.

- **Text** — a positional block after the logger name, empty parts left out; a project without a workspace keeps its slash:

  ```
  [..] [debug] (git) [7f3a01 codehydra/ws-logs workspace:switch@git-worktree/create shortcut] ListBranches …
  [..] [info]  (dispatcher) [9c2144 codehydra/ project:resolve ui] dispatch parent=7f3a01 causation=…
  ```

  `caller`/`api` are not in the block; they are on the dispatch line where they enter the tree.

- **JSON** — `scope` is an object: `{"logger":"git","trace":"7f3a01","intent":…,"project":…,"ws":…,"path":…,"origin":…,"caller":…,"api":…,"module":…,"hook":…}`.

- **A line's own path goes in its scope, never its context.** A call site that knows which workspace, file or directory a line is about says so with `logger.scoped({ path })` — or, knowing the workspace only by its ref, `logger.scoped({ workspace: ref })`, which names `project/ws` from the ref itself — held for life by an object that belongs to one workspace (the agent providers), made inline for a one-off line. It is resolved at write time against a path→name index the store keeps, filled by the dispatcher whenever a resolve step names a workspace with its path (`setLogTarget`): the workspace itself shows as `project/ws` and writes no `path=`; a path inside one shows that workspace plus `path=` relative to it; any other path is written in full and the line claims **no** workspace — not even the ambient one, which may be another workspace's (a callback inheriting a foreign frame). So `workspacePath=`/`workspace=` context keys do not exist any more; `path=` in a line is always what is left after that resolution.
- `scope.*` is reserved: `LogContext` rejects such keys by type, and `toLogContext` drops them from runtime records (extension-sent context).
- Extension logs (`api:log`) arrive outside any dispatch; each sidekick connection's logger is `extensionLogger.scoped({ workspace: <its ref>, origin: "sidekick" })`. Renderer lines are unscoped.
- **A workspace's lines in its IDE.** `Logging.onLine(listener)` sees every line — level, logger, scope, message, context — before the file's level and logger filters. The workspace-log module (`workspace-log-module.ts`) forwards each debug-and-up line whose scope names a workspace to that IDE's **CodeHydra Log** channel (`ui:appendOutput` with `log: true`, levelled lines → a VS Code `LogOutputChannel`, whose own level decides what is kept). Held by name until `workspace:created` brings the workspace's ref, then by `createWorkspaceOutput` (`workspace-output.ts`, shared with the hook-output sink): batched per tick, up to 1000 lines while the IDE is away, flushed on connect, dropped on deletion. A line listener must never log — its line would come back.
- Test loggers (`createMockLogger`, `createBehavioralLogger`) fold a `scoped` hint into the line's context as `scope.path`/`scope.origin`, so a test asserts it like any context key. Spreading `SILENT_LOGGER` into a spy logger loses scoped lines (its `scoped` is silent) — use `createMockLogger()`.

### Logger Names/Scopes

| Logger        | Module                    | Description                           |
| ------------- | ------------------------- | ------------------------------------- |
| `[badge]`     | BadgeManager              | App icon badge updates                |
| `[process]`   | LoggingProcessRunner      | Spawned processes, stdout/stderr      |
| `[network]`   | DefaultNetworkLayer       | HTTP fetch, port operations           |
| `[fs]`        | DefaultFileSystemBoundary | File read/write operations            |
| `[git]`       | SimpleGitClient           | Git commands                          |
| `[opencode]`  | OpenCodeClient            | OpenCode SSE connections              |
| `[pidtree]`   | PidtreeProvider           | Process tree lookups                  |
| `[plugins]`   | PluginModule              | Plugins: hooks, automations, runner   |
| `[api]`       | IPC Handlers              | API request/response timing           |
| `[window]`    | WindowManager             | Window create/resize/close            |
| `[view]`      | ViewManager               | View lifecycle, mode changes          |
| `[app]`       | Application Lifecycle     | Bootstrap, startup, shutdown          |
| `[ui]`        | Renderer Components       | Dialog events, user actions           |
| `[extension]` | ApiServer                 | Extension-side logs forwarded to main |
| `[presenter]` | PresentationModule        | ui:event intake, ui:state pushes      |

(An abridged list — [CONFIGURATION.md](CONFIGURATION.md) carries the full set of `LoggerName` values.)

### Payload Size

A log line's context must be bounded by something small. Anything that scales
with user data — a git branch list, a file's contents, a screenshot, an SDK
response — belongs in the log as a size, an id, or a count, not verbatim.
`FileSystemBoundary.writeFileBuffer` is the pattern: it logs `size`, never
`content`.

The file rotates at 20 MB and bug reports ship a gzipped tail of it, so an
unbounded line does not merely bloat the log — it evicts the context a report
is read for. Payloads also leave the machine: bug reports attach the log, so a
line that dumps a dialog's render model or a screenshot is exfiltrating what it
renders.

`[presenter]` logs each `ui:state` push at two fidelities:

| Level   | Context key | Content                                                                                                                                              |
| ------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `debug` | `state`     | Bounded projection: frames as keys, dialogs as `id` + `kind`, a hibernated `main.screenshot` as its length. Rows, notifications, and flags verbatim. |
| `silly` | `snapshot`  | The verbatim snapshot, unbounded.                                                                                                                    |

The projection is built from a mapped type over `UiState`, so a new field is a
compile error until it is deliberately projected. Both lines fire at `silly`.

### Log File Location

| Environment | Path                                                           |
| ----------- | -------------------------------------------------------------- |
| Development | `./app-data/logs/2025-12-16T10-30-00-abc123.log`               |
| Linux       | `~/.local/share/codehydra/logs/2025-12-16T10-30-00-abc123.log` |
| macOS       | `~/Library/Application Support/Codehydra/logs/...`             |
| Windows     | `%LOCALAPPDATA%\Codehydra\logs\...`                            |

### Usage in Services

Services receive a Logger via constructor injection (required parameter):

```typescript
class IdeServerModule {
  constructor(
    config: IdeServerConfig,
    processRunner: ProcessRunner,
    httpClient: HttpClient,
    portManager: PortManager,
    logger: Logger // Required
  ) {
    this.logger = logger;
  }

  async start(): Promise<void> {
    this.logger.info("Starting the IDE server");
    // ...
    this.logger.info("Started", { port, pid });
  }
}
```

### Usage in Renderer

Renderer components use `createLogger` from `$lib/logging`:

```svelte
<script lang="ts">
  import { createLogger } from "$lib/logging";

  const logger = createLogger("ui");

  function handleDialogOpen() {
    logger.debug("Dialog opened", { type: "create-workspace" });
  }

  function handleSubmit() {
    try {
      // ...
      logger.debug("Dialog submitted", { type: "create-workspace" });
    } catch (error) {
      logger.warn("UI error", { component: "Dialog", error: error.message });
    }
  }
</script>
```

**Svelte 5 Guidance**: Call logger methods in event handlers and lifecycle hooks (`onMount`, `onDestroy`), NOT inside `$effect()` or `$derived()` runes.

## Agent Integration

The agent integration layer provides real-time agent status monitoring for AI agents running in each workspace. Currently supports OpenCode and Claude Code with extensible architecture for future agent types.

### Agent Abstraction Layer

The agent abstraction layer (`src/agents/`) defines interfaces for pluggable agent implementations:

| Interface            | Purpose                                     | Scope                    |
| -------------------- | ------------------------------------------- | ------------------------ |
| `AgentSetupInfo`     | Binary distribution, config file generation | Singleton per type       |
| `AgentServerManager` | Server lifecycle (start, stop, restart)     | Shared across workspaces |
| `AgentProvider`      | Connection and status tracking              | One per workspace        |

**Agent status types:** `"none"` | `"idle"` | `"busy"`

For detailed agent system documentation including provider interface, status tracking, MCP integration, and implementation guide, see [AGENT_PROVIDERS.md](AGENT_PROVIDERS.md).

### IPC Channels

| Channel                  | Type    | Payload                             | Description                       |
| ------------------------ | ------- | ----------------------------------- | --------------------------------- |
| `agent:status-changed`   | Event   | `{ workspacePath, status, counts }` | Status update for workspace       |
| `agent:get-status`       | Command | `{ workspacePath: string }`         | Get status for specific workspace |
| `agent:get-all-statuses` | Command | `void`                              | Get all workspace statuses        |
| `agent:refresh`          | Command | `void`                              | Trigger immediate scan            |

## API Server Interface

CodeHydra and VS Code extensions communicate via Socket.IO WebSocket connection. The protocol supports bidirectional communication:

- **Server → Client**: CodeHydra sends VS Code commands to extensions
- **Client → Server**: Extensions call CodeHydra API methods

### Architecture Overview

```
┌───────────────────────────────────────────────────────────────────────────┐
│                      CodeHydra (Electron Main)                            │
│                                                                           │
│  ┌─────────────────────────────────────────────────────────────────────┐  │
│  │  ApiServer                                                       │  │
│  │                                                                     │  │
│  │  connections: Map<workspacePath, Socket>                            │  │
│  │                                                                     │  │
│  │  Server → Client:                                                   │  │
│  │  ───► "command" (execute VS Code commands)                          │  │
│  │                                                                     │  │
│  │  Client → Server:                                                   │  │
│  │  ◄─── "api:workspace:getStatus" → ApiResult<WorkspaceStatus>     │  │
│  │  ◄─── "api:workspace:getMetadata" → ApiResult<Record<...>>       │  │
│  │  ◄─── "api:workspace:setMetadata" → ApiResult<void>              │  │
│  │  ◄─── "api:log" → (fire-and-forget, no response)                    │  │
│  │                                                                     │  │
│  │  API handlers registered via onApiCall() callback pattern           │  │
│  │  (ApiServer remains agnostic to API layer)                       │  │
│  └─────────────────────────────────────────────────────────────────────┘  │
│                                           ▲                               │
│                                           │ api-server-module adds     │
│                                           │ handlers during app:start     │
│  ┌────────────────────────────────────────┴────────────────────────────┐  │
│  │  createApiServerModule() - src/modules/api-server-module.ts   │  │
│  │                                                                     │  │
│  │  Workspace path resolution:                                         │  │
│  │  1. appState.findProjectForWorkspace(workspacePath)                 │  │
│  │  2. generateProjectId(project.path)                                 │  │
│  │  3. path.basename(workspacePath) as WorkspaceName                   │  │
│  │  4. If not found → return { success: false, error: "..." }          │  │
│  │                                                                     │  │
│  │  Dispatches intents via Dispatcher after resolution                 │  │
│  └─────────────────────────────────────────────────────────────────────┘  │
└───────────────────────────────────────────────────────────────────────────┘
                    │ WebSocket (localhost only)
                    ▼
┌───────────────────────────────────────────────────────────────────────────┐
│                    codehydra extension (VSCodium)                         │
│                                                                           │
│  ┌─────────────────────────────────────────────────────────────────────┐  │
│  │  extension.js                                                       │  │
│  │                                                                     │  │
│  │  // Socket.IO client                                                │  │
│  │  socket.on("command", handler)           // inbound: execute cmd    │  │
│  │  socket.emit("api:workspace:...", ack)   // outbound: API calls     │  │
│  │                                                                     │  │
│  │  // Connection state management                                     │  │
│  │  let connected = false;                                             │  │
│  │  let pendingReady = [];  // queue for whenReady()                   │  │
│  │                                                                     │  │
│  └─────────────────────────────────────────────────────────────────────┘  │
│                                                                           │
│  ┌─────────────────────────────────────────────────────────────────────┐  │
│  │  exports.codehydra = {                                              │  │
│  │    whenReady(): Promise<void>             // resolves when connected│  │
│  │    log: {                                                           │  │
│  │      silly/debug/info/warn/error(msg, ctx?) → fire-and-forget      │  │
│  │    }                                                                │  │
│  │    workspace: {                                                     │  │
│  │      getStatus(): Promise<WorkspaceStatus>                          │  │
│  │      getMetadata(): Promise<Record<string, string>>                 │  │
│  │      setMetadata(key, value): Promise<void>                         │  │
│  │    }                                                                │  │
│  │  }                                                                  │  │
│  │                                                                     │  │
│  │  Error handling: Returns rejected Promise with clear message        │  │
│  │  (matches ApiResult pattern - no throwing)                       │  │
│  │                                                                     │  │
│  │  Timeout: 10s (matches COMMAND_TIMEOUT_MS)                          │  │
│  └─────────────────────────────────────────────────────────────────────┘  │
└───────────────────────────────────────────────────────────────────────────┘
                    │
                    │ vscode.extensions.getExtension()
                    ▼
┌───────────────────────────────────────────────────────────────────────────┐
│                    Third-party extension                                  │
│                                                                           │
│  const ext = vscode.extensions.getExtension('codehydra.sidekick');        │
│  const api = ext?.exports?.codehydra;                                     │
│  if (!api) throw new Error('codehydra extension not available');          │
│                                                                           │
│  await api.whenReady();  // wait for connection                           │
│  const status = await api.workspace.getStatus();                          │
│  const metadata = await api.workspace.getMetadata();                      │
│  await api.workspace.setMetadata('note', 'Working on feature X');         │
└───────────────────────────────────────────────────────────────────────────┘
```

### Protocol Messages

**Server → Client (Commands):**

| Event     | Payload          | Response             | Description             |
| --------- | ---------------- | -------------------- | ----------------------- |
| `command` | `CommandRequest` | `ApiResult<unknown>` | Execute VS Code command |

**Client → Server (API Calls):**

| Event                          | Payload                  | Response                           | Description                       |
| ------------------------------ | ------------------------ | ---------------------------------- | --------------------------------- |
| `api:workspace:getStatus`      | (none)                   | `ApiResult<WorkspaceStatus>`       | Get workspace dirty/agent status  |
| `api:workspace:getMetadata`    | (none)                   | `ApiResult<Record<string,string>>` | Get all workspace metadata        |
| `api:workspace:setMetadata`    | `SetMetadataRequest`     | `ApiResult<void>`                  | Set or delete metadata key        |
| `api:workspace:executeCommand` | `ExecuteCommandRequest`  | `ApiResult<unknown>`               | Execute a VS Code command         |
| `api:workspace:create`         | `WorkspaceCreateRequest` | `ApiResult<Workspace>`             | Create a new workspace in project |

**Types:**

```typescript
interface CommandRequest {
  readonly command: string;
  readonly args?: readonly unknown[];
}

interface SetMetadataRequest {
  readonly key: string; // Must match /^[A-Za-z][A-Za-z0-9-]*$/
  readonly value: string | null; // null deletes the key
}

type ApiResult<T> = { success: true; data: T } | { success: false; error: string };
```

### Connection Lifecycle

1. **ApiServer starts** on dynamic port in main process
2. **The IDE server spawns** with `_CH_API_PORT` env var
3. **Extension activates** and reads env var
4. **Extension connects** with `auth: { workspacePath }` (normalized path)
5. **Server validates** auth and stores connection by normalized path
6. **Bidirectional communication** begins with acknowledgment callbacks

### API Wiring

The CodeHydra API connects ApiServer to the intent dispatcher via MCP handlers that dispatch intents directly:

```typescript
// MCP handlers dispatch intents directly through the Dispatcher
function createMcpHandlers(dispatcher: Dispatcher, apiServer: ApiServer) {
  return {
    getStatus: async (workspacePath) => {
      // 1. Resolve workspace path
      // 2. Dispatch workspace:getStatus intent
      // 3. Return result
    },
    getMetadata: async (workspacePath) => {
      /* similar — dispatches workspace:getMetadata intent */
    },
    setMetadata: async (workspacePath, key, value) => {
      /* similar — dispatches workspace:setMetadata intent */
    },
  };
}
```

### Error Handling

- **Unknown workspace**: Returns `{ success: false, error: "Workspace not found" }`
- **Invalid metadata key**: Returns `{ success: false, error: "Invalid key format" }`
- **API exceptions**: Caught and mapped to `{ success: false, error: message }`
- **Timeout**: 10 seconds per request (client-side)

### Type Declarations for Third-Party Extensions

TypeScript declarations for the API are in:
`extensions/sidekick/api.d.ts`

Third-party extension developers should copy this file into their project for type safety.

## External URL Handling

All URLs opened from VSCodium → external system browser:

- Implemented via `setWindowOpenHandler` returning `{ action: 'deny' }`
- Platform-specific: `xdg-open` (Linux), `open` (macOS), `start` (Windows)

## Binary Distribution

CodeHydra downloads its binaries instead of bundling them: VSCodium (reh-web) always, and an agent only when it is not installed on the system. All downloads go through `src/utils/binary-download` (`downloadBinary`: an archive to extract, or — no `archiveExtension` — a single executable saved as `destDir/executablePath` under a temp name and renamed; an optional `sha256` is checked before anything is written; `destDir` is removed on failure) over `HttpClient`, `FileSystemBoundary` and `ArchiveExtractor`.

### Agent binaries

`binary-resolver.ts` (`createAgentBinaryResolver`) decides which executable an agent runs, the same way for Claude and OpenCode:

1. `version.<agent>` set → that version under `<bundles>/<agent>/<version>/`, downloaded if missing. A channel word (`latest`/`stable` for Claude, `latest` for OpenCode) is resolved to a version first. Beats a system install.
2. Otherwise the first `<agent>` on the app's PATH whose `--version` exits 0 with a supported major (Windows also probes the npm `.cmd` shim, spawned through a shell). The version the probe reported is carried along — for OpenCode it decides which server API the workspace speaks (1.x or 2.x); a PATH install of any other major is skipped like one that does not run.
3. Otherwise the agent's default channel (Claude `stable`, OpenCode `latest`).

Nothing is recorded: the version directories are the record ("installed" = the directory holds the executable). A channel is re-resolved at every start (`prepare()`, memoized per launch after it succeeds). A failed lookup falls back to the newest downloaded version; a newer version than the one downloaded starts a background download, and `current()` switches once it lands, so workspaces launched afterwards run it. `bundleVersionsInUse()` feeds the cleanup `bundle` rule (in use + in flight; null until resolved).

Each workspace snapshots `current()` at `startWorkspace` and passes it on: Claude's terminal gets `_CH_CLAUDE_BIN` (plus `DISABLE_AUTOUPDATER=1` for a download), OpenCode's server is spawned with it (kept per workspace for restarts; `autoupdate: false` in 1.x / `update: "disable"` in 2.x for a download) and its terminal gets `_CH_OPENCODE_BIN`. The wrappers run that path and never search PATH themselves.

Download coordinates live in each agent's `setup-info.ts`:

| Agent    | Channel lookup                                                          | Download                                                                                                                                                                                                                                                          |
| -------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude   | `downloads.claude.ai/claude-code-releases/<channel>` (a version string) | `<version>/manifest.json` → `<version>/<platform>-<arch>/claude[.exe]`, raw file, sha256-checked                                                                                                                                                                  |
| OpenCode | where `github.com/anomalyco/opencode/releases/latest` redirects         | 1.x: `releases/download/v<version>/opencode-<os>-<arch>.{tar.gz,zip}`, extracted, no checksum. 2.x: GitHub releases carry no platform binaries, so the npm platform package (`@opencode/cli-<os>-<arch>`, a `.tgz` whose `package/bin/` is promoted), no checksum |

OpenCode downloads are routed by the resolved version's major, so the channel flipping from a 1.x to a 2.x tag switched the download source with it. The test harness resolves each major's newest release separately, from npm's dist-tags (`opencode-ai` for 1.x, `@opencode/cli` for 2.x; `resolveLatestOpenCode` in `src/utils/testing/ensure-binaries.ts` — test-only, the app has no per-major channel), to seed its two OpenCode lanes.

Claude's manifest also lists musl builds; they are unused, since Electron itself needs glibc. Windows builds are x64 only (`assertWindowsX64`).

### VSCodium

`VSCODIUM_VERSION` (`src/modules/ide-server-module/vscodium.ts`, overridable by `version.vscodium`) pins the IDE server; the setup screen downloads it on first start.

### Development, CI and `--download-binaries`

Nothing is downloaded at `pnpm install`: the first `pnpm dev` downloads like a production first start, and the boundary project fetches the latest OpenCode once per run in its globalSetup (`src/test/global-setup-boundary.ts`, via `ensureBinaryForTests` in `src/utils/testing/ensure-binaries.ts`), so parallel test files never extract into the same bundle directory. `codehydra --download-binaries` (a boolean config key, handled in `main.ts` before `app:start`, `src/modules/download-binaries.ts`) downloads VSCodium and both agents — the configured version, else the default channel, whatever is installed — then exits; the e2e `download-binaries` project seeds its root with it.

**Windows Note**: VSCodium publishes an official reh-web build for every platform CodeHydra targets, including Windows x64, so Windows is a first-class path with no special per-platform build step.

## VS Code Setup

### Startup Flow with Preflight

The application uses a preflight phase to detect what needs installation, enabling selective setup:

```
app.whenReady()
       │
       ▼
  regenerateWrapperScripts()   # Always regenerate (cheap, ~1ms)
       │
       ▼
  preflight()                  # Check what's installed
       │
       ├─► missingBinaries?    # vscodium/<version>/ exists?
       ├─► missingExtensions?  # Extension directories exist?
       ├─► outdatedExtensions? # Bundled extension version matches?
       └─► markerValid?        # .setup-completed with schemaVersion 1?
       │
       ▼
  needsSetup?  ──NO──►  Normal startup (services start immediately)
       │ YES
       ▼
  Show SetupScreen     # Blocking UI with progress bar
       │
       ▼
  validateAssets()     # Check manifest.json exists
       │
       ▼
  Run SELECTIVE setup:
  1. downloadBinaries()      # Only download missing binaries
  2. cleanExtensions()       # Remove outdated extensions only
  3. installExtensions()     # Only install missing/outdated extensions
  4. setupBinDirectory()     # Create CLI wrapper scripts in bin/
  5. writeCompletionMarker() # .setup-completed (schemaVersion: 1)
       │
       ▼
  On success: Show "Setup complete!" (1.5s) → Continue to normal startup
  On failure: Show error with Retry/Quit buttons
```

**Key behaviors:**

- **Wrapper scripts regenerated on EVERY startup**: Cheap operation ensures scripts always match current binary versions
- **Preflight is read-only**: Only checks filesystem, no network calls
- **Selective setup**: Only installs what's missing/outdated based on preflight results
- **No full clean**: `cleanVscodeDir()` is NOT called; only specific outdated extensions are removed

### Asset Files

VS Code extension sources are stored in the `extensions/` directory at the project root:

```
extensions/
├── external.json              # External extension IDs and versions (downloaded at build time)
├── README.md                  # Documentation for adding extensions
└── sidekick/                  # Custom extension source
    ├── package.json
    ├── extension.js
    └── api.d.ts
```

### Build Process

1. `pnpm build:extensions` - auto-discovers extension folders, packages them to `dist/extensions/`, downloads external extensions from VS Code Marketplace, and generates `manifest.json` (flat array of all extensions)
2. `pnpm build:devtools` - runs the installed Electron once to extract its DevTools frontend to `dist/devtools/` (skipped while it is from that Electron version); the `browser-cdp` module serves it to the DevTools split of a browser tab
3. `vite-plugin-static-copy` - copies `dist/extensions/*` and `dist/devtools/*` to `out/main/assets/` during build
4. `pnpm build` - runs all steps sequentially

**Note:** External extensions are downloaded during the build process, not at runtime. This ensures reproducible builds and eliminates runtime network dependencies for extension installation.

### Distribution Build

The `dist/` directory contains both intermediate build artifacts and final distributables:

```
dist/
├── extensions/                # Extension builds (intermediate, copied to out/main/assets/)
│   ├── codehydra-sidekick-*.vsix
│   └── extensions.json
├── win-unpacked/              # Unpacked Windows app (for debugging)
├── linux-unpacked/            # Unpacked Linux app (for debugging)
├── CodeHydra-0.1.0.exe        # Windows portable executable
└── CodeHydra-0.1.0.AppImage   # Linux AppImage
```

**Distribution commands:**

| Command           | Platform   | Output                          |
| ----------------- | ---------- | ------------------------------- |
| `pnpm dist`       | Current OS | Platform-specific distributable |
| `pnpm dist:win`   | Windows    | `dist/CodeHydra-x.x.x.exe`      |
| `pnpm dist:linux` | Linux      | `dist/CodeHydra-x.x.x.AppImage` |

**Note:** Cross-platform builds have limitations - Windows portable can only be built on Windows, Linux AppImage can only be built on Linux.

### Runtime Asset Resolution

```
out/main/assets/ (ASAR in prod)
    │
    └─► *.vsix ──► <app-data>/vscode/ ──► node out/server-main.js --install-extension
```

- `PathProvider.vscodeAssetsDir` resolves to `<appPath>/out/main/assets/`
- Node.js `fs` module reads transparently from ASAR in production
- Files are copied to app-data before use (external processes can't read ASAR)

### Directory Structure

```
<app-data>/
├── .setup-completed               # JSON: { schemaVersion: 1, completedAt: "ISO" }
├── bin/                           # CLI wrapper scripts (regenerated every startup)
│   ├── code (code.cmd)            # VS Code CLI wrapper
│   └── opencode (opencode.cmd)    # OpenCode wrapper (redirects to versioned binary)
├── vscodium/
│   └── <version>/                 # e.g., 1.126.04524/
│       ├── node[.exe]             # Bundled Node.js — what we spawn
│       ├── out/server-main.js     # Server entry point
│       ├── bin/codium-server[.cmd]  # Launcher wrapper (unused; see IdeServer.entryArgs)
│       └── bin/remote-cli/codium[.cmd]  # Terminal `code` CLI target
├── opencode/
│   └── <version>/                 # e.g., 0.1.47/
│       └── opencode[.exe]         # Actual opencode binary
├── vscode/
│   ├── sidekick-0.0.3.vsix     # Copied from assets for installation
│   ├── extensions/
│   │   ├── codehydra.sidekick-0.0.1/  # Installed by VSCodium
│   │   └── sst-dev.opencode-X.X.X/    # Installed by VSCodium
│   └── user-data/
│       └── User/
│           ├── settings.json      # Copied from assets
│           └── keybindings.json   # Copied from assets
├── runtime/                       # VSCodium runtime files
└── projects/                      # Git worktrees
```

### Setup Versioning

The setup system uses a **preflight-based approach** instead of a single version number. On every startup:

1. **Preflight checks** detect what's missing/outdated:
   - Binary versions (vscodium, opencode directories exist?)
   - Extension versions (each extension in manifest.json array must match installed version)
   - Marker validity (has `schemaVersion: 1`?)

2. **Selective setup** runs only for components that need installation

The `.setup-completed` marker uses `schemaVersion` (not `version`) to track marker format changes:

```json
{
  "schemaVersion": 1,
  "completedAt": "2025-12-23T10:30:00.000Z"
}
```

**When `schemaVersion` changes**: Only for marker format/preflight architecture changes.
**When binary/extension versions change**: Preflight detects missing components automatically; no marker change needed.

### Codehydra Extension

The custom codehydra extension (packaged as `.vsix` at build time) runs on VS Code startup to:

1. Close sidebars to maximize editor space
2. Open OpenCode terminal automatically
3. Clean up empty editor groups

This provides an optimized layout for AI agent workflows.

### CLI Wrapper Scripts

During VS Code setup, CLI wrapper scripts are generated in `<app-data>/bin/`. These scripts enable command-line tools to work in the integrated terminal.

**Generated Scripts:**

| Script                      | Purpose                                                     |
| --------------------------- | ----------------------------------------------------------- |
| `code` / `code.cmd`         | VS Code CLI (VSCodium's remote-cli)                         |
| `opencode` / `opencode.cmd` | Redirects to `<app-data>/opencode/<version>/opencode[.exe]` |

**Note**: The IDE server is launched directly via its absolute binary path (resolved from the `IdeServer` descriptor), not via a wrapper script.

**Environment Configuration (in the IDE server module):**

When spawning the IDE server, the module modifies the environment:

1. **PATH prepend**: `<app-data>/bin/` is prepended to PATH
2. **EDITOR**: Set to `<binDir>/code --wait --reuse-window`
3. **GIT_SEQUENCE_EDITOR**: Set to same value as EDITOR

**Script Generation (in VscodeSetupService):**

```
setupBinDirectory()
    │
    ├── mkdir bin/
    ├── resolveTargetPaths() → { codeRemoteCli, ideServerBinary, opencodeBinary }
    ├── generateScripts(platformInfo, targetPaths) → GeneratedScript[]
    └── for each script:
        ├── writeFile(binDir + filename, content)
        └── if needsExecutable: makeExecutable(path) [Unix only]
```

**Git Integration:**

With EDITOR configured, git operations open in VSCodium:

- `git commit` - Opens commit message editor
- `git rebase -i` - Opens interactive rebase editor
- Any tool respecting `$EDITOR`

## Keyboard Capture System

CodeHydra uses a **unified main-process keyboard capture system** where all shortcut detection happens in the main process.

### Architecture Overview

```
┌─────────────────────────────────────────────────────────────────────────┐
│ Main Process — capture: shortcut-module                                  │
│  ├─ Registers before-input-event on ALL WebViews (workspace + UI)       │
│  ├─ Alt+X → dispatch set-shortcut-active (skipped if isModalOpen:       │
│  │    restricted mode, only "b" forwarded, no broadcast)                │
│  ├─ Action keys while active → dispatch shortcut:key                    │
│  └─ Alt release / Escape / blur → dispatch set-shortcut-active(false)   │
├─────────────────────────────────────────────────────────────────────────┤
│ Main Process — interpret: presenter                                      │
│  ├─ shortcut:active → recompute ui.mode (shortcut > dialog > hover > …)  │
│  └─ shortcut:key → navigate / jump / dialog action against its model,   │
│      updating the snapshot or dispatching the matching intent           │
├─────────────────────────────────────────────────────────────────────────┤
│ Renderer: pure render of the snapshot                                    │
│  └─ reads ui.mode → ShortcutOverlay visibility + CSS z-order            │
│      (no action execution, no setMode round trip)                       │
└─────────────────────────────────────────────────────────────────────────┘
```

### Key Detection Flow

| User Action            | Main Process                             | Renderer (from snapshot)                 |
| ---------------------- | ---------------------------------------- | ---------------------------------------- |
| Alt+X pressed          | dispatch `set-shortcut-active(true)`     | overlay shows (`ui.mode === "shortcut"`) |
| Action key (↑↓0-9 etc) | dispatch `shortcut:key` → presenter acts | row/active reflect the new snapshot      |
| Escape / Alt released  | dispatch `set-shortcut-active(false)`    | overlay hides                            |

### ShortcutController State Machine

```
                              ┌──────────┐
              ┌───────────────│  NORMAL  │◄────────────────────────────────┐
              │               └────┬─────┘                                 │
              │                    │                                       │
              │ Alt up             │ Alt down                              │
              │ (suppress)         │ (preventDefault)                      │
              │                    ▼                                       │
              │            ┌─────────────┐                                 │
              │            │ ALT_WAITING │                                 │
              │            └──────┬──────┘                                 │
              │                   │                                        │
              │     ┌─────────────┼─────────────┐                          │
              │     │             │             │                          │
              │  Alt up      non-X key       X down                        │
              │  (suppress)  (let through)      │                          │
              │     │             │             ▼                          │
              │     │             │      • preventDefault                  │
              │     │             │      • dispatch set-shortcut-active    │
              │     │             │      • focusUI()                       │
              │     │             │             │                          │
              └─────┴─────────────┴─────────────┘                          │
                                                                           │
              Main process returns to NORMAL, UI has focus ────────────────┘
```

**While in shortcut mode**, action keys (↑↓Enter Delete O 0-9) are captured and dispatched as `shortcut:key` domain events that the presenter interprets. Unknown keys pass through to the focused view.

### Key Files

| File                                              | Purpose                                                          |
| ------------------------------------------------- | ---------------------------------------------------------------- |
| `src/modules/shortcut-module.ts`                  | Main-process key capture (before-input-event) → shortcut intents |
| `src/modules/presentation/presentation-module.ts` | Receives shortcut events; computes `ui.mode`                     |
| `src/modules/presentation/navigation.ts`          | Shortcut navigation over the rows the presenter renders          |
| `src/renderer/App.svelte`                         | Reads `ui.mode` from the snapshot; renders overlay/z-order       |

### Design Decisions

1. **Main owns detection AND interpretation**: capture (shortcut-module) and navigation/mode (presenter) both live in main — no renderer shortcut logic, eliminating focus/key races.
2. **Mode is computed, not commanded**: the presenter derives `ui.mode` from its own state and ships it in the snapshot; the renderer never sets mode.
3. **Alt+X over a modal**: `isModalOpen()` doesn't block Alt+X — it downgrades it to restricted mode (only the bug-report key `b` forwarded, no `set-shortcut-active` broadcast), so a bug report stays reachable over any modal / the startup screens without lighting up the overlay or trapping focus.
4. **Coalesced pushes**: snapshot pushes batch per microtask, so mode recomputes that don't change anything are collapsed.

## Data Flow

### Opening a Project

```
User: Click "Open Project"
  → System folder picker
  → IPC: api:project:open → project:open intent dispatched (payload.initial = true)
  → OpenProjectOperation runs "prepare" hook point (local paths only):
      → GitProjectModule: offer git init for a non-repo directory, then the
        repo's unmanaged worktrees for adoption (only when payload.initial —
        startup restore and automation re-run this same intent and must not
        raise a dialog). Cancel aborts the add.
  → OpenProjectOperation runs "resolve" hook point:
      → GitProjectModule: validate the git repository (or clone from URL), and
        report the project's type ("git") and its config
  → "discover": GitProjectModule hands the project's worktrees to the registry
  → "register": ProjectStoreModule assigns the id and badge color, saves the record
  → "backfill": HibernationModule gives a hibernated workspace without a
    `hibernated-at` one (its screenshot's time, else now), before the announcement
  → Emits project:opened domain event (every row; awake ones loading)
  → If nothing is active: switch to the first awake workspace (sidebar order)
  → Operation dispatches workspace:open per awake worktree, one at a time, the
    active one first (asked before each), else sidebar order
  → If 0 worktrees: the creation panel stays
```

### Switching Workspaces

```
User: Click workspace (or keyboard shortcut)
  → IPC: api:workspace:switch → workspace:switch intent dispatched
  → SwitchWorkspaceOperation runs "activate" hook:
      → ViewModule: attach target view, set bounds, detach previous view
  → Emits workspace:switched domain event → UiIpcModule → sendToUI → Renderer
```

### Creating a Workspace

```
User: Click [+], fill dialog, click OK
  → Validate name (frontend)
      → If invalid: show error, stay in dialog
      → If valid: continue
  → IPC: api:workspace:create → workspace:open intent dispatched
  → OpenWorkspaceOperation runs hook points:
      → "create": WorkspaceRegistryModule refuses a taken name, then
                  GitProjectModule creates git worktree and hands
                  it to the registry, which writes its metadata file
      → "provision": PluginModule runs the plugins' after-worktree-created
      → "prepare": PluginModule runs the plugins' before-workspace-opened
                   (its env goes to the agent and the editor's terminals)
      → "setup": AgentModule starts agent server (with that env)
      → "finalize": IdeServerModule creates .code-workspace file;
                    WorkspaceRegistryModule reports the metadata it holds now
  → Operation dispatches workspace:switch to activate the new workspace
  → Emits workspace:created domain event → UiIpcModule → sendToUI → Renderer
```

### Closing a Project

```
User: Click [x] on project row
  → IPC: api:project:close → project:close intent dispatched
  → CloseProjectOperation:
      → Dispatches workspace:delete { removeWorktree: false } per workspace (runtime teardown)
      → Runs "close" hook point:
          → ProjectStoreModule: drop the project, remove its record (frees its color)
          → GitProjectModule: remove the empty workspaces dir; with removeLocalRepo
            delete the project's own directory, or its clone if it has a remoteUrl
      → Emits project:closed domain event → UiIpcModule → sendToUI → Renderer
  (NO files or git data deleted unless removeLocalRepo is true; that flag
   implies removeAll, so the per-workspace deletes become full worktree
   deletions, and a non-interactive dispatch is refused while workspaces exist)
```

## IPC Contract

All IPC channels are defined in `src/shared/ipc.ts` with TypeScript types for compile-time safety.

**Architecture Note**: IPC handlers in `UiIpcModule` create typed intents and dispatch them through the Dispatcher. They only perform input validation and intent construction -- all business logic lives in operations and hook modules. See [Intent-Based Architecture](#intent-based-architecture) for details.

### Commands (renderer → main)

| Channel                           | Payload                             | Response            | Description                                    |
| --------------------------------- | ----------------------------------- | ------------------- | ---------------------------------------------- |
| `api:project:open`                | `{ path: string }`                  | `Project`           | Open project, discover workspaces              |
| `api:project:close`               | `{ projectId, removeLocalRepo? }`   | `void`              | Close project, optionally delete its directory |
| `project:list`                    | `void`                              | `Project[]`         | List all open projects                         |
| `project:select-folder`           | `void`                              | `string \| null`    | Show folder picker dialog                      |
| `workspace:create`                | `{ projectPath, name, baseBranch }` | `Workspace`         | Create workspace, create view                  |
| `workspace:remove`                | `{ workspacePath, deleteBranch }`   | `RemovalResult`     | Remove workspace, destroy view                 |
| `workspace:switch`                | `{ workspacePath }`                 | `void`              | Switch active workspace                        |
| `workspace:list-bases`            | `{ projectPath }`                   | `BaseInfo[]`        | List available branches                        |
| `workspace:update-bases`          | `{ projectPath }`                   | `UpdateBasesResult` | Fetch from remotes                             |
| `workspace:is-dirty`              | `{ workspacePath }`                 | `boolean`           | Check for uncommitted changes                  |
| `api:workspace:get-opencode-port` | `{ projectId, workspaceName }`      | `number \| null`    | Get OpenCode server port                       |
| `ui:set-dialog-mode`              | `{ isOpen: boolean }`               | `void`              | Swap UI layer z-order                          |
| `ui:focus-active-workspace`       | `void`                              | `void`              | Return focus to VS Code                        |

### Events (main → renderer)

| Channel              | Payload                                          | Description                               |
| -------------------- | ------------------------------------------------ | ----------------------------------------- |
| `project:opened`     | `{ project: Project }`                           | Project was opened                        |
| `project:closed`     | `{ path: string }`                               | Project was closed                        |
| `workspace:created`  | `{ projectPath: string, workspace: Workspace }`  | Workspace was created                     |
| `workspace:removed`  | `{ projectPath: string, workspacePath: string }` | Workspace was removed                     |
| `workspace:switched` | `{ workspacePath: string }`                      | Active workspace changed                  |
| `shortcut:enable`    | `void`                                           | Shortcut mode activated                   |
| `shortcut:disable`   | `void`                                           | Shortcut mode deactivated (race recovery) |

**Note**: `shortcut:enable` and `shortcut:disable` are defined as channel constants but are not typed in the `IpcEvents` interface (they use simple void payloads).

### IPC Data Flow

```
┌─────────────┐  IPC invoke   ┌────────────────┐  dispatch   ┌────────────┐  hooks   ┌──────────┐
│  Renderer   │ ────────────► │ UiIpcModule │ ─────────► │ Dispatcher │ ───────► │ Modules  │
│  (Svelte)   │               │ (intent+IPC)   │            │ +Operation │          │(services)│
│             │ ◄──────────── │                │ ◄────────── │            │ ◄─────── │          │
└─────────────┘  IPC events/   └────────────────┘  domain     └────────────┘  results └──────────┘
                 response       (sendToUI)         events
```
