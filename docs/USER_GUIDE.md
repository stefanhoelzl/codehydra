# CodeHydra User Guide

Run multiple AI agents in parallel, each in its own isolated workspace.

**Contents**

1. [Why CodeHydra?](#why-codehydra)
2. [Quick start](#quick-start)
3. [Core concepts](#core-concepts)
4. [Using CodeHydra](#using-codehydra)
5. [Configuration](#configuration)
6. [Plugins](#plugins)
7. [Agents](#agents)
8. [CLI and MCP](#cli-and-mcp)
9. [Troubleshooting](#troubleshooting)

## Why CodeHydra?

Ever had an AI agent make changes to files you were actively working on? Or
waited for one task to finish before starting the next? CodeHydra solves these
problems by giving each AI agent its own isolated workspace.

![CodeHydra showing multiple workspaces with AI agents running in parallel](screenshot.png)

Imagine starting your morning by spinning up three workspaces: one for the
sprint task, one for that refactoring you've been meaning to do, and one for the
AI to investigate a flaky test. All running in parallel, none stepping on each
other's toes.

- **No more conflicts** — each agent works in its own git branch with its own files
- **No more waiting** — run multiple tasks simultaneously
- **No more context switching** — jump between workspaces instantly

## Quick start

Run CodeHydra with npx or uvx:

```sh
npx codehydra@latest
```

```sh
uvx --refresh codehydra
```

Or download it from
[GitHub Releases](https://github.com/stefanhoelzl/codehydra/releases).

On first launch, unless an agent is already set (in `config.json`, as
`--agent`, or as `CH_AGENT`), CodeHydra asks which coding agent to
use — **Claude Code** or **OpenCode** — and whether to make the
[`ch` command](#the-ch-command) available in every shell (unchecked by
default; it is the `cli.install-global` setting). Then it downloads what it needs: the
embedded editor, and the agent unless it is already installed (see
[Which agent binary runs](#which-agent-binary-runs)). Then open a project
and create your first workspace. Want to run multiple agents? Just create more
workspaces — each one gets its own worktree and agent session.

## Core concepts

### Project

A git repository opened in CodeHydra. Projects are containers that hold your
workspaces. Open a local folder, or clone straight from a git URL — remote
projects are kept as a bare clone with worktrees created on demand.

### Workspace

An isolated development environment with its own branch, files, and AI agent
session. Workspaces are git worktrees, so changes in one never affect another.
Each one opens in a full VSCodium editor with the agent in a terminal.

A workspace is named once, after its branch when it is created, and keeps
that name for good: switching it to another branch (`git switch`, a detached
HEAD) changes the branch it shows, not its name. A name stays taken while its
workspace exists, so a new workspace cannot reuse it even when no branch is
called that any more. Give it a different label with a title instead.

### Scratch

A built-in project for quick questions that belong to no project. Its
workspaces are plain empty folders, not git worktrees, under `Scratch` in the
[workspaces folder](#where-workspaces-live), and each has an agent and an
editor like any other workspace. Scratch is always open and cannot be closed:
with no awake scratch workspace it sits under
[Inactive projects](#inactive-projects); with one, its card leads the
sidebar.

A scratch workspace is ready almost at once: CodeHydra keeps one opened in the
background, editor and agent already up, and creating a scratch workspace
takes that one and opens the next in the background. Choose Scratch as the
project in the [New workspace form](#creating-a-workspace): it has no Name
field — scratch workspaces are named with two random words, such as
`amber-fox` — and an optional **Title** instead. Choosing another agent, a
permission mode or a named agent than the defaults opens a workspace the
regular way, which takes as long as any other. A Claude Code agent still asks
to trust each new folder before it starts.

To skip the form, press <kbd>Alt</kbd>+<kbd>X</kbd>, then
<kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>Enter</kbd>: CodeHydra takes the
workspace kept in the background, under its two-word name, with the default
agent and no title, and switches to it.

The agent of the workspace kept in the background is already running when you
take it, so its **Prompt** reaches it as a
[message](#messages-to-a-running-agent) in your own words rather than at
launch: Claude Code shows it as sent by another session, and in
bypass-permissions mode on macOS and Linux holds it until you approve it in
the agent's terminal.

Hibernate, wake and delete scratch workspaces like any other. Deleting one
removes its folder, files and all, once you confirm with **Remove**; the
confirmation warns how many files the folder holds. A delete
from the command line or an agent refuses a folder that holds files unless it
is told to ignore warnings (`ch ws delete --ignore-warnings`). The
workspace kept in the background is never listed; if CodeHydra quits before it
is taken, the next start deletes it. If it cannot be opened, CodeHydra tries
again after 5 seconds, 30 seconds and 5 minutes, then not before the next
scratch workspace is created; with telemetry on, the failure is reported.

From the command line or an agent, `ch ws create <name> --project Scratch`
(with `--title`) creates a scratch workspace the regular way.

### Hibernation

A workspace you're not using can be put to sleep to free its editor and agent
server. Hibernating stops every [process](#processes) the workspace started.
A hibernated workspace keeps its branch and files and shows a
screenshot of where you left it — wake it any time to pick up where you left
off, or give it a [wakeup](#wakeups) that wakes it when
something happens.

Waking resumes the workspace's Claude conversation (`claude --continue`).
Claude Code deletes conversations older than its `cleanupPeriodDays` setting
(30 days by default) whenever a session starts. So the conversation of a
workspace that sleeps longer still exists when you wake it, the Claude that
CodeHydra starts sets `cleanupPeriodDays` high enough to cover the oldest
hibernated workspace in your open projects, plus 60 days. This applies to
every conversation and overrides your own value from Claude's settings files,
except a managed (organization) setting. A workspace hibernated before
CodeHydra recorded when counts from the time it is given when its project opens
(see [Switching, hibernating and waking](#switching-hibernating-and-waking)). Not covered: hibernated workspaces
in closed projects, and a `claude` you start outside CodeHydra, which deletes
old conversations by your own setting.

### Agent status

Each workspace reports its agent's status:

| Status    | Meaning                                                                                        |
| --------- | ---------------------------------------------------------------------------------------------- |
| **None**  | No agent running                                                                               |
| **Idle**  | Done, or waiting on you (including a pending permission prompt or a dialog open in its editor) |
| **Busy**  | Working on a task                                                                              |
| **Mixed** | Several agent sessions, some idle and some busy                                                |

The sidebar shows it on every workspace row; see
[Status indicators](#status-indicators). The status also records when it last
changed between none, idle and working (busy or mixed), as `changedAt` in
`ch ws status` — the time a busy row counts from.

You'll hear a sound when an agent goes idle, so you can stay productive
without constantly checking the screen. When a Claude Code turn ends, the
workspace goes idle about a second later: if the agent goes straight on, say
because a background task just finished, it stays busy and there is no sound. On macOS and Windows the app icon
carries a badge: ● when every agent is busy, ◐ when some are done (no badge on
Linux).

## Using CodeHydra

### The sidebar

The sidebar is a card at the left of the window: the **Find** field on top, the
[Inactive projects](#inactive-projects) entry below it, a card per project with
its workspaces, notifications below them, and a footer. Projects are sorted by
name, after [Scratch](#scratch) when it has a card.

- **Collapsed**, it is a rail: each project's letter with the
  [status glyphs](#status-indicators) of its awake workspaces, below one moon
  that stands for all the inactive projects. It expands when you point at the rail, in shortcut
  mode, while Find, a dialog or the New workspace form is open, and whenever
  there are no workspaces. While the pointer is on it, it stays expanded, also
  when Find or the New workspace form closes under it.
- **Docked**, it stays expanded beside the workspace, which shrinks to the
  rest of the window instead of being covered. Toggle it with the dock button
  in the footer (or <kbd>Alt</kbd>+<kbd>X</kbd>, <kbd>D</kbd>); the choice is
  saved as `sidebar.mode` (`overlay`, the default, or `docked`). Docked, resting
  the pointer on the sidebar is not a hover: a workspace an agent opens in the
  background takes the view as it would with the sidebar collapsed.
- **Resize** it by dragging its right edge (at least 288 px, at most 75% of the
  window); the width is saved as `sidebar.width`. Docked, the workspace
  follows the drag.
- The **footer** counts all workspaces by [status](#status-indicators), and has
  **+** (New workspace), the **pulse** (process summary, below), the **bar
  chart** ([statistics](#statistics)), the **dock**
  button, the **speaker** (mute the [sound](#notifications-and-updates)), the
  **gear** (settings) and **?** (this guide). Hover any sidebar icon for what it
  does.
- The **process summary** shows the CPU, memory and number of processes of what
  each workspace runs, e.g. `12% · 874M · 7`, on the second line of each awake
  row. A bar above the footer shows all of CodeHydra, each number
  behind its icon (a chip for CPU, a memory stick, stacked layers for the
  processes): every workspace's processes plus CodeHydra's own (its window, the
  editor server and their helpers), each counted once; hover it for the split.
  Until the first count arrives it shows dashes. Three buttons on the bar's
  left pick how much it shows (the current one highlighted):
  - **Total**: just that one row.
  - **Breakdown**: a row each for the workspaces, the code server (the editor
    server and what it runs for no workspace) and CodeHydra itself (its
    window and helpers), which add up to the total.
  - **Process tree**: every process, under Workspaces › project › workspace,
    Code server and CodeHydra, each row with the totals of everything below
    it. Everything starts expanded; click a row to fold or unfold it. Hover a
    process for its command line, pid, directory and ports. A workspace's
    processes have a **×** on hover that stops the process and everything it
    started: click it, then **Kill?** to confirm (moving away cancels). The
    tree takes a quarter of the sidebar's height and scrolls; drag its top
    edge to resize it (saved), double-click the edge to go back to a quarter.

  Toggle the summary with the pulse button (highlighted while on) or
  <kbd>Alt</kbd>+<kbd>X</kbd>, <kbd>P</kbd>; turning it back on returns to
  the level you used last. The choice is saved as `sidebar.process-summary`
  (`off`, the default, `total`, `breakdown` or `tree`). It refreshes every few
  seconds, only while it is on, and hibernated workspaces have none. See
  [Processes](#processes) for what counts as a workspace's process.

A **project card** has a header bar with the project's letter, its name (a
cloud marks a cloned project), and on hover a trash icon (close the project)
and **+** (a new workspace in this project). Each open project's letter has a
color of its own: a project you open takes the first color no other open project
has, and keeps it until you close it, also across restarts. With more than 12
projects open, colors repeat.

- Click the header bar to **collapse** the project to its header, and again to
  expand it; each project remembers this, also after a restart, until you close
  it. Switching to a workspace in a collapsed project expands it, and so does
  creating one there, also when an agent or automation does, and a workspace
  there whose agent finishes (stops working to wait for you). An agent that only
  starts up idle, as at startup, leaves it collapsed. The header
  counts the project's workspaces like the footer
  ([status](#status-indicators)). Short of room, the name is cut off, the
  counts never; a click on a count
  collapses or expands like the rest of the header, except on the hibernated
  button below. Collapsing
  the project you are in moves you to the first awake workspace of the next
  expanded project, as <kbd>Alt</kbd>+<kbd>X</kbd>, <kbd>↓</kbd> would from its
  last workspace, or to the New workspace form when there is none. Shortcut
  navigation skips the workspaces of collapsed projects, and CodeHydra never
  moves you into one by itself: at start, or after you delete, hibernate or
  close what you were on, you land in an expanded project or on the form.
- Its **hibernated workspaces** are folded away. In an expanded project, a
  button in the header counts the hibernated and the **automated** ones (with a
  [wakeup](#wakeups), they wake by themselves; see
  [status](#status-indicators)); it is a bare moon while every one of them is
  being deleted or failed to delete, which it does not count. Click it to show
  them at the top of the card: the hibernated ones, most recently hibernated
  first, then the automated ones in their own color. Moving the pointer off the
  card, or clicking anything else in it, folds the list away again. The
  hibernated workspace you are on stays shown.
- <kbd>Alt</kbd>+<kbd>X</kbd>, <kbd>T</kbd> shows or hides the current
  project's list, as the button does.
- <kbd>Alt</kbd>+<kbd>X</kbd>, <kbd>C</kbd> collapses or expands the current
  project, as a click on its header does.
- Notifications (clone progress, failures, updates) stack at the bottom of the
  sidebar, newest on top; repeats merge into one card with a count. One about
  a workspace names it, and clicking the name goes there. The stack takes at
  most a third of the sidebar's height and scrolls beyond that.
- A [question](#asking-you) open in a workspace's editor (`ch ws ask`,
  `select`, `input`, `pick-file`) turns its row green
  ([status](#status-indicators)). A
  `ch ws ask --sidebar` question is a card in the row instead, with its answers
  as buttons and a × to cancel. When one arrives for a row out of sight, the
  sidebar brings it into view: it expands a collapsed project, unfolds the
  Inactive projects entry and opens a folded hibernated list (not while Find is
  open).

#### Inactive projects

A project without an awake workspace — it has none, or only hibernated and
automated ones — gets no card of its own. All such projects share one slim
entry at the top of the list, **Inactive projects**: their letters stacked
(three, then `+N`) and the number of their hibernated and automated workspaces.
A project whose hibernated workspace you are on keeps its card.

- Click the entry to unfold a line per project: its letter, name, the moon/alarm
  counts and, on hover, a trash icon (close the project) and a lit **+**.
- Click a line (or its **+**) to open the New workspace form for that project.
- Click its moon/alarm counts to show the project's hibernated workspaces below
  the line, the automated ones last; click one to wake it.
- The entry folds shut shortly after the pointer leaves it, and a line's
  hibernated list as the pointer leaves the line.
- As soon as a project has an awake workspace — a new one, or one you woke — it
  moves back to a card of its own, and the card is highlighted; when its last
  awake workspace hibernates, it moves into the entry. A collapsed project's
  setting applies again once it has a card.
- While Find is open, every project is a card, so Find searches them all.

A workspace row shows its title, or else the title of its agent's session (see
[Session titles](#session-titles)), or else its name; with a title, the
second line shows the workspace's subtitle — for a git project the branch it
has checked out, after a branch icon — or its name when it has none (a detached
HEAD). Tags follow, each in its color and with its label. With the process summary on, every awake row has
a second line, ending in the workspace's CPU and memory at the row's right edge;
the subtitle and tags clip to leave them room. Find matches the subtitle too. A title that does not fit ends in
"…"; hover the row for its full title, its branch and all its tags with their
descriptions. The end of the first line shows how long the agent has been working while it works — `42s`, then
`5m`, `1h 5m`, counted from when it last started (hover the spinner for the
start time) — and for a hibernated workspace how long it has slept. The count
restarts whenever the agent stops to wait for you, a permission prompt included. Hovering a row shows its actions: hibernate
(moon) and remove (trash), or retry and remove for one that could not be
opened, or remove for a hibernated one.

#### Status indicators

Every workspace row starts with a status glyph, and the collapsed rail shows the
same glyphs. Where workspaces are counted — the footer, a project's header and
its hibernated button — each count carries the glyph of what it
counts, and only counts above zero are shown; hover a count to have it named. A
workspace counts by the glyph it shows now: a hibernated one being deleted
counts as loading, not as hibernated.

| Glyph                                                   | Meaning                                                           | Counted in             |
| ------------------------------------------------------- | ----------------------------------------------------------------- | ---------------------- |
| Red spinner                                             | The agent is working                                              | footer, project header |
| Grey spinner                                            | Being created, opened or removed                                  | footer, project header |
| Green dot with a halo                                   | The agent is waiting for you, new since your last visit           | footer, project header |
| Green dot                                               | The agent is waiting for you, and you have seen it since          | footer, project header |
| Hollow dot                                              | No agent running (also while its agent is still starting)         | footer, project header |
| Red warning                                             | Could not be opened (the reason on hover), or its deletion failed | —                      |
| Moon                                                    | Hibernated                                                        | footer, project header |
| Moon in the automated color (alarm clock in the counts) | Hibernated with a [wakeup](#wakeups): automated                   | footer, project header |

A row also turns green while a question or dialog about that workspace is
waiting for you — a question open in its editor, a hook trust question, a failed
deletion — including the placeholder row of a workspace still being created.

The halo tells you that something changed since you last looked. A green dot
gets it when its agent finishes (stops working) or starts up idle — at
startup, when a project opens, when a workspace wakes — while you are not
looking at it, and while a question or dialog about it waits for you. You have
seen a workspace while it is the one shown and the CodeHydra window has focus:
going there takes the halo off, and an agent that finishes while you are
watching never gets one. A workspace with several agents gets it once the last
of them finishes. A waiting question keeps its halo until it is answered, even
while you are on it. Nothing of this is saved: after a restart every idle
workspace has its halo again, except the one you are on. Footer and project
header count both green dots as one; the count's dot has the halo while any of
them does, and hovering it names how many are new.

### Opening and closing projects

Open a project from the New workspace form (**Open project folder** or
**Clone from Git**), or with `ch project open <path|url>`.

- A folder that is not a git repository asks to **initialize** one (git init
  with an initial commit).
- A repository that already has worktrees CodeHydra does not manage asks which
  to **adopt**. An adopted workspace is named after the branch it has at
  adoption (its directory on a detached HEAD, with any `:` turned into `-`)
  and keeps that name, like every other workspace. The adoption belongs to
  the worktree, so it holds whatever is checked out there.
- **Clone** accepts `org/repo`, `github.com/org/repo`, and https, ssh and
  `git://` URLs, but not a path or `file://` URL on this machine — open that
  folder instead. Progress shows inline and as a sidebar card; **Continue in
  background** (or <kbd>Escape</kbd>) lets it finish on its own. A failed clone
  shows git's reason — except for a GitHub URL: GitHub answers a missing
  repository and one your git credentials can't read the same way, so there
  the dialog names both causes instead: if the repository exists, check that git on this machine is signed in
  with an account or token that can access it; if it doesn't exist yet,
  **Create on GitHub** (initialize it with a README so it can be cloned) and
  **Retry Clone**.

A project's workspaces are listed as soon as CodeHydra has found them —
opening them takes a while (git and an agent start each). Each awake one shows
a spinner until it is open. They open one at a time, top to bottom, except that
the one you are looking at goes next; selecting a row that is still opening
shows its **Loading workspace...** panel. Hibernated workspaces are not
opened. Opening a project does not move you: its rows appear in the sidebar,
and you pick one. A workspace still opening cannot be hibernated or deleted yet.

A workspace that could not be opened keeps its row with a warning triangle; hover
it for the reason. Its panel (and its row, on hover) offers **Retry**, which
opens it again, and **Delete**.

**At start** CodeHydra reopens every project it had open this way. The
**Loading workspace...** screen only lasts until each project has listed its
workspaces; then you land on the topmost awake workspace of an expanded project
(on the New workspace form when no expanded project has one) while the rest keep
opening.

To **close** a project, hover its header and click the trash icon. By default
its worktrees stay on disk and reappear when you open it again. The dialog
offers:

- **Remove all workspaces and their branches**;
- for a cloned project, **Keep cloned repository** (unchecked: the clone is
  deleted);
- for a local project, **Remove project directory from disk** (which implies
  removing all workspaces).

### Creating a workspace

Click **+** in the sidebar's footer (or <kbd>Alt</kbd>+<kbd>X</kbd>,
<kbd>Enter</kbd>), or **+** in a project's header for a workspace in that
project. The form has:

- **Project** — the project whose **+** you clicked; from the footer,
  preselected with the project of the workspace you came from (the project you
  opened most recently when you have just opened one), unless you have already
  started filling in the form.
- **Name** — becomes the git branch. Type a new name, or pick an existing local
  or remote branch to check it out (which also fills in its base). Letters,
  digits and `-_./`, starting with a letter or digit, at most 100 characters,
  no `..`, and not the name of an existing workspace. Nor can it clash with an
  existing local branch the way git forbids: with a branch `a/b` there can be no
  `a`, and with a branch `a` no `a/b` (`ch ws create` and automations refuse it
  too). A remote branch that clashes like that is not offered.
- **Base branch** — what a new branch forks from (default: the project's
  default branch). Cached branches show at once while a fetch runs.
- For [Scratch](#scratch), no Name and no Base branch: an optional **Title**
  instead, and the name is chosen for you.
- **Prompt** (optional) — sent to the agent as soon as the workspace is ready.
- **Agent**, **Agent name**, **Permission mode** — shown when there is a
  choice: more than one agent installed, a named agent or persona, Claude's
  permission modes.

**Create** is enabled once the form is valid; **Reset** or <kbd>Escape</kbd>
clears it (otherwise it keeps what you typed). The new row shows a spinner
until the workspace is ready; you can select it meanwhile (its panel says
**Loading workspace...**), and you land on it when it is done, unless you moved
away in the meantime: then you stay where you went.

While the form holds anything you typed or picked, nothing but you takes you off
it: a workspace an agent or automation creates or wakes in the background does
not land on its own, and an agent's `ch ws switch` does not happen (it reports
`switched: false`). Clicking a row, shortcut mode and clicking a desktop
notification still switch. Once the form is empty again (**Reset**,
<kbd>Escape</kbd> or **Create**), background workspaces land as before.

Every new workspace gets a blue **new** tag until you first switch to it, so
one you left while it was being created — or one an agent or automation made —
is easy to spot. Turn this off with `auto-tag.new`.

### Switching, hibernating and waking

- **Switch** — click a row, or in shortcut mode use the arrows or a number.
- **Find** — click the Find field at the top of the sidebar (or
  <kbd>Alt</kbd>+<kbd>X</kbd>, <kbd>F</kbd>, or <kbd>/</kbd> while the sidebar has
  the focus). While it has the focus every project is expanded and their
  hibernated workspaces, automated ones included, are shown;
  <kbd>Alt</kbd>+<kbd>X</kbd>, <kbd>T</kbd> hides or shows them for all
  projects at once. Typing filters the rows: every space-separated word must appear in the
  workspace's title, name, project, or a tag's name, label or description
  (`sna 4-` finds the `4-…` workspaces of `snapsync`), and each is marked where
  it first matches. A marker sits on the current workspace (else the
  first match); <kbd>↑</kbd>/<kbd>↓</kbd>, <kbd>Page Up</kbd>/<kbd>Page Down</kbd>,
  <kbd>Home</kbd>/<kbd>End</kbd> move it, and <kbd>Enter</kbd> goes to its
  workspace (waking it if it is hibernated). <kbd>Escape</kbd> clears the field
  and returns to the workspace. Leaving the field puts every project back as
  it was.
- **Hibernate** — hover a ready row and click its moon, or press
  <kbd>Alt</kbd>+<kbd>X</kbd>, <kbd>H</kbd> on the active workspace (or
  `ch ws hibernate`). Any workspace can hibernate, busy or not, without a
  confirmation; the row flies into its project's moon, and hibernating the
  active one moves you to another, or to the New workspace form when there is none.
- **Wake** — click its row (it wakes and you go there), click the screenshot
  of the hibernated workspace you are on, or press <kbd>Alt</kbd>+<kbd>X</kbd>,
  <kbd>H</kbd> again. If you switch anywhere while it wakes, you stay there. A
  wake you did not ask for (a wakeup script, an agent, `ch ws wake`) never moves
  you.
- **How long it has slept** — a hibernated row shows its age (`now`, `40m`,
  `5h`, `3d`, `2w`) at the end of the row; hovering the age, and the
  hibernated screen, add the date and time it was hibernated. `ch ws status`
  (MCP `workspace_get_status`) reports it as `hibernated` and `hibernatedAt`.
  A workspace hibernated before CodeHydra recorded the time gets one when its
  project opens: when its hibernated screen was captured, or, without one, the
  moment the project opened (its age then starts at `now`).
- **A blank editor** — if the process that draws the editors crashes, every
  open workspace goes grey at once; CodeHydra notices within a few seconds
  and reloads them all. If a single workspace's editor shuts down or navigates
  away on its own, CodeHydra reloads that workspace's editor after about 15
  seconds. Either way, open files come back, and the agent terminal reopens
  with a new agent that continues the conversation; whatever the agent was
  doing at that moment is interrupted. If the agent from before the reload is
  still running, CodeHydra stops it, so a workspace never runs two; when the
  computer is too busy to check right away (just after waking from a long
  sleep, say), it keeps trying for about an hour. If the reload does not help,
  hibernate and wake the workspace.

### Wakeups

A workspace can carry one **wakeup**: what decides when it wakes from
hibernation. It is usually set by the workspace's own agent before it goes to
sleep, and it wakes the workspace on whichever comes first:

- its **wakeup script**, which runs every poll and says when to wake — "wake
  me when CI on PR #12 finishes" — or, **blocking**, runs once from
  hibernation and wakes it when it returns — "wake me when `feature-x` is
  deleted" ([`ch wait-until`](#waiting-for-workspaces) is made for it);
- its **timeout**: whatever it waits for, it wakes at the latest this long
  after it hibernated — 14 days unless given another (`--timeout 10d`) or none
  (`--timeout never`), so a wakeup that never comes (a buggy script, a
  condition that never turns true) cannot leave it asleep and forgotten. A
  timeout alone is a wakeup too: `ch ws hibernate --timeout 2h` naps for two
  hours. A workspace you hibernate without any wakeup has no timeout.

```sh
ch ws hibernate --wakeup 'gh pr checks 12 >/dev/null && echo "{\"action\":\"wake\",\"message\":\"CI on #12 passed\"}" || true'
ch ws hibernate --wakeup-blocking 'ch wait-until --deleted feature-x'
ch ws hibernate --timeout 2h                      # a nap
ch ws hibernate --wakeup '…' --timeout 10d        # …or after 10 days at the latest
```

- **Setting it** — `ch ws hibernate` with any of the options below sets it
  and hibernates in one call; `ch ws wakeup set` sets it on its own (on an
  awake workspace it arms the next hibernation). A workspace has at most one
  wakeup; setting one replaces the old one as a whole, and hibernating without
  any of these options keeps the one it has. `ch ws wakeup clear` removes it,
  `ch ws wakeup show` shows it, with how its script last ran, the timeout in
  effect and, while hibernated, the `deadline` (also in `ch ws status`). From
  MCP: `workspace_hibernate`, `workspace_set_wakeup`,
  `workspace_clear_wakeup`, `workspace_get_wakeup`, with the same fields; from
  an automation: `workspace.wakeup.set` / `workspace.wakeup.clear` items, or
  the same fields on a `workspace.hibernate` item.

  | Option                                                             | Meaning                                                                                                      |
  | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
  | `--wakeup <script>` (`ws wakeup set <script>`)                     | The wakeup script (`-` reads it from stdin)                                                                  |
  | `--wakeup-blocking <script>` (`ws wakeup set --blocking <script>`) | A blocking wakeup script, instead of `--wakeup`                                                              |
  | `--shell bash\|powershell\|cmd`                                    | The script's shell (default `bash`, Git Bash on Windows)                                                     |
  | `--env KEY=VALUE`                                                  | A variable of the script's own; repeat for several                                                           |
  | `--timeout <duration>`                                             | Wake at the latest this long after hibernating: `90s`, `30m`, `12h`, `10d`, `2w`, or `never` (default `14d`) |

  A wakeup that waits for nothing (`--timeout never` alone) is refused.

- **When the script runs** — while the workspace is hibernated, never while
  it is awake: on every poll (`poll.interval`, default 60 seconds) for its
  first day asleep, then every 15 minutes, and every 2 hours once it has slept
  a week. The first run is on the next poll after hibernating (or after a
  script is set), and every hibernated workspace's script runs once the app
  has opened its projects. It is killed after `poll.timeout` (default 30
  seconds). It runs in the worktree, with `ch` on `PATH` (so `ch ws …` acts
  on that workspace), `CH_WORKSPACE_DIR` and its own variables set — plus the
  repository's [secrets](#secrets-from-a-password-manager), fetched for that
  run (its own variables win; while they cannot be loaded, the script is
  skipped) — and `{"workspace": <ref>, "project": <ref>, "workspacePath": …}`
  on stdin. `plugins.enabled` does not stop it. As every script does
  ([How scripts run](#how-scripts-run)), a bash script runs with
  `-eo pipefail`: a command that fails stops it, so catch the failures you
  expect (`… || rc=$?`).
- **What the script prints** — nothing, or `{"action":"keep"}`, keeps the
  workspace asleep. `{"action":"wake","message":"…"}` wakes it.
- **A blocking script** runs once, from the moment the workspace hibernates
  (or it is set on a hibernated workspace) until it returns, with no
  `poll.timeout`; it is started again when the app starts, so it should be
  safe to run again (`ch wait-until` is). It runs like a polled one otherwise
  (worktree, `ch`, variables, secrets, stdin). Exit 0 wakes the workspace,
  with what it printed, if anything, as the message to its agent. Exit 75
  starts it again at the next poll. Woken any other way, or when the app
  quits, the script is stopped. `ch ws wakeup show` says since when it runs
  (`runningSince`).
- **Woken** — by its wakeup, a workspace wakes in place (you stay where you
  are) and its agent gets a [message](#messages-to-a-running-agent) signed
  `CodeHydra · wakeup`: the script's message, if any, or why it woke (that its
  timeout passed). Woken with a message, it goes from loading straight to busy
  and stays busy until its agent has handled the message, so it chimes once,
  when that is done. There is no delete: to have a workspace deleted, wake it
  with a message asking its agent to delete it.
- **Any wake clears it** — the wakeup's own, yours, an automation's. It is
  one-shot, so a condition that is still true cannot wake the workspace again
  the moment you hibernate it.
- **Failures** — a script that exits other than 0, or (polled) prints
  something that is not one of the above, wakes the workspace: its agent is told what went
  wrong (the failure, the end of the script's output and where its run logs
  are), so a broken script never leaves a workspace asleep for good. Exit 75
  or a timeout is a temporary failure: the script runs again at its next
  poll, and only once its failures have gone on for ten minutes does it wake
  the workspace. A polled script's failure also raises **Wakeup script failed**, once per
  distinct message, with an **Open log** button; it closes by itself once a
  run succeeds or the workspace is woken. `ch ws wakeup show` lists the
  failure with its run log, kept under `<data directory>/logs/wakeup/`.
- A hibernated workspace with a wakeup is **automated**: the sidebar lists it
  apart, in its own color, after the project's other hibernated workspaces;
  hover its row to see what wakes it.

### Waiting for workspaces

`ch wait-until` blocks until other workspaces get somewhere, then prints how,
in one sentence:

```sh
ch wait-until --deleted feature-x                       # until feature-x is deleted
ch wait-until --hibernated a --hibernated b --all        # until both are hibernated
ch wait-until --woken reviewer --deleted feature-x       # whichever comes first
ch wait-until --deleted feature-x --timeout 2h || echo "still there"
```

- `--deleted <workspace>` waits until that workspace is deleted, or closed
  with its project; `--hibernated <workspace>` until it is hibernated;
  `--woken <workspace>` until it is awake. They repeat, for several
  workspaces, and mix. A workspace is named as for `--workspace`: its name
  (your own project first), `<project>::<name>` or its
  [ref](#workspace-and-project-refs). A name that is not open fails the
  command (exit 6); a full ref that is no longer open counts as gone.
- It waits for **states**, not changes: a workspace already in its state
  counts at once (`--hibernated` on a hibernated one returns straight away).
  A workspace that is gone — deleted, or its project closed — counts as in
  every state: it never will be now.
- It returns as soon as the first one is there, or, with `--all`, once every
  one has been (one that got there stays counted even if it leaves that state
  again before the others get there).
- `--timeout <duration>` (`90s`, `30m`, `12h`, `10d`, `2w`) gives up after that
  long: exit 1, saying what it was still waiting for. Without it, it waits for
  as long as it takes — run it as a background call.
- It reacts the moment a workspace is deleted, hibernates or wakes, or a
  project is closed. A workspace cannot wait for itself. It is a shell
  command only (no MCP tool: an MCP call cannot wait that long).
- As a [blocking wakeup script](#wakeups), it wakes a hibernated workspace
  when it returns, and its sentence is the message its agent gets:
  `ch ws hibernate --wakeup-blocking 'ch wait-until --deleted feature-x'`.

### Deleting a workspace

Hover a ready row (or one that could not be opened) and click its trash icon
(or <kbd>Alt</kbd>+<kbd>X</kbd>, <kbd>Delete</kbd>). The dialog checks the
workspace and warns about what deleting it would lose, as its project type
words it — for a git project, uncommitted changes and commits not merged into
its base, e.g. "Uncommitted changes · 2 commits not merged into main";
confirming deletes anyway. Tick
**Keep branch** to keep the git branch. (From `ch` or MCP, a workspace with
uncommitted or unmerged work is refused unless told to ignore warnings.)

Deleting the workspace you are on moves you to another one, or to the New workspace form when there is none. Select the
deleting workspace to watch it: a progress panel shows the steps — terminating
[processes](#processes), stopping the agent server, closing the editor, running the
plugins' `before-worktree-deleted` hooks (if any plugin has one; **Cancel**
stops it while it runs), removing the worktree. If the deletion finishes while you are on it,
you are moved away again; if it fails, you stay, and the panel offers
**Retry**, **Kill & Retry** (with a table of the processes holding files open)
and **Dismiss**, which force-removes the workspace from CodeHydra even if files
remain on disk (a branch you chose to keep is kept). <kbd>Escape</kbd> on a
failed panel means Dismiss.

Deleting closes every terminal of the workspace, the ones you opened as well as
the agent's. Closing the window or quitting while a deletion runs lets it finish
first, for up to 30 seconds, so a workspace you deleted does not come back on
the next start. A workspace that is just opening gets up to 5 seconds to finish;
the ones still waiting their turn open on the next start.

### Workspace options

What a workspace can be created or deleted with beyond its name depends on its
project's type. A git project takes:

| Option       | When   | Meaning                                                                                                                                         |
| ------------ | ------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `base`       | create | Branch to fork from (default: the project's default branch) — the form's **Base branch**                                                        |
| `tracking`   | create | Existing remote branch to check out with upstream set, e.g. `origin/feature-x`. Not in the form: pick the remote branch as the **Name** instead |
| `keepBranch` | delete | Keep the git branch (default: `false`) — the dialog's **Keep branch**                                                                           |

The [Scratch](#scratch) project takes one: `title` (create), the workspace's
title — the form's **Title**.

Every way of creating or deleting a workspace takes them by name, next to its
own fields: `ch ws create <name> [base] --tracking …` and `ch ws delete
--keep-branch`, the MCP tools `workspace_create` / `workspace_delete`, an
automation's `workspace.create` items and the extension API. An option the
project's type does not take is refused as a usage error (`ch` exits `2`) —
for a project opened from a URL, once it has been cloned. Plugin hooks receive
them as `options` ([`after-worktree-created`](#after-worktree-created),
[`before-worktree-deleted`](#before-worktree-deleted)).

### Notifications and updates

- **Sound** — played when a workspace's idle count goes up (including an agent
  that reports idle when it first connects). Mute it with the speaker button in
  the sidebar's footer (or <kbd>Alt</kbd>+<kbd>X</kbd>, <kbd>M</kbd>); the
  choice is saved as `silent`.
- **OS notifications** — "CodeHydra agent needs your attention", only while the
  CodeHydra window is not focused; clicking one brings the window forward and
  switches to that workspace. By default only the first agent to finish while
  all were busy notifies (`notification`).
- **Sidebar cards** — clone progress, failures and updates appear as cards at
  the bottom of the sidebar. The same card raised again stacks into one with a
  counter. Dismissing a card closes it; clicking a button (on a card that asks
  something) answers it and closes it. A card about a workspace names it — click the title to go there — and
  goes away when the workspace is deleted. Agents, scripts and hooks can raise
  their own with `ch notification show` (see
  [Sidebar notifications](#sidebar-notifications)).
- **Updates** — checked at startup, every 4 hours and on resume. A sidebar
  card offers **Install**, shows the download, then **Restart Now**; closing
  CodeHydra instead installs the downloaded update too (it takes a moment after
  the window closes). Dismissing silences that version (a newer one shows
  again). **Always download** downloads this one and from then on downloads
  updates without asking (`update` = `auto`): you only see the download
  and **Restart Now**, and CodeHydra never restarts by itself. A failed
  automatic download is retried at the next check until you dismiss its card.
  `update` = `off` turns update checks off; a changed mode applies at the
  next check. Only for DMG, NSIS and AppImage builds.
- **Bug reports** — <kbd>Alt</kbd>+<kbd>X</kbd>, <kbd>B</kbd> opens **Report a
  Bug**; your config (secrets redacted) and logs are attached, and it is sent
  even with telemetry off.

### Keyboard shortcuts

Hold <kbd>Alt</kbd> and tap <kbd>X</kbd> to enter shortcut mode, and keep
holding <kbd>Alt</kbd> while you press:

| Key                                      | Action                                                                           |
| ---------------------------------------- | -------------------------------------------------------------------------------- |
| <kbd>↑</kbd> / <kbd>↓</kbd>              | Previous / next workspace                                                        |
| <kbd>←</kbd> / <kbd>→</kbd>              | Previous / next idle workspace                                                   |
| <kbd>1</kbd>-<kbd>9</kbd>, <kbd>0</kbd>  | Jump to the numbered workspace (numbers are shown in shortcut mode)              |
| <kbd>Enter</kbd>                         | Open the New workspace form                                                      |
| <kbd>Shift</kbd>+<kbd>Enter</kbd>        | Create a [scratch](#scratch) workspace at once, without the form                 |
| <kbd>F</kbd>                             | Find a workspace (the sidebar's Find field)                                      |
| <kbd>Delete</kbd> / <kbd>Backspace</kbd> | Delete the active workspace                                                      |
| <kbd>H</kbd>                             | Hibernate / wake the active workspace                                            |
| <kbd>T</kbd>                             | Step the hibernated list: hidden, hibernated, automated too (Find: all projects) |
| <kbd>C</kbd>                             | Collapse / expand the active workspace's project                                 |
| <kbd>D</kbd>                             | Dock / undock the sidebar                                                        |
| <kbd>P</kbd>                             | Show / hide the process summary in the sidebar                                   |
| <kbd>M</kbd>                             | Mute / unmute the sound played when an agent goes idle                           |
| <kbd>S</kbd>                             | Open settings                                                                    |
| <kbd>B</kbd>                             | Report a bug (also works while a dialog is open)                                 |
| <kbd>Escape</kbd>                        | Leave shortcut mode                                                              |

Releasing <kbd>Alt</kbd> or leaving the window also ends shortcut mode.
Navigation skips hibernated workspaces and the workspaces of collapsed
projects; the numbers count the awake workspaces of expanded projects.

### Background processes: `ch bg`

When an agent leaves a process running in the background — a dev server, a
file watcher, a `tail -f` — the workspace stays **busy** so you know work is
still in flight and your machine won't sleep mid-task. That's the right default
for something you're waiting on, but a dev server you started just to test a
change shouldn't pin the workspace busy forever.

Prefix a long-lived background command with `ch bg` (or the equivalent
`ch-bg`) and that shell no longer keeps the workspace busy:

```sh
ch bg npm run dev
```

In Claude Code, a monitor (the `Monitor` tool, which watches a command's
output in the background) counts as a background shell: it keeps the
workspace busy, unless its command runs through `ch bg`. So does a monitor a
Claude plugin starts on its own, for as long as it runs.

It runs the command unchanged, with the same output and exit code (128 + the
signal number when a signal kills it, as a shell reports it), and only
tells CodeHydra to leave the workspace status alone. It matters only for
Claude Code: OpenCode's background shells never affect its status, so there it
simply runs the command.

A background sub-agent keeps the workspace busy too, with either agent. An
agent that spawns one and then keeps talking with you — an orchestrator handing
out work while you discuss the next step — can opt it out by starting the
sub-agent's description with `[bg]` (case doesn't matter):

```text
[bg] review the auth module
```

In Claude Code, a workflow (the `Workflow` tool, which always runs in the
background) counts as a background sub-agent: it keeps the workspace busy until
it finishes, unless its script's `meta.description` starts with `[bg]`.

Once the agent's turn ends and only `[bg]` sub-agents and workflows (and `ch bg` shells) are
still running, the workspace goes **idle**, so it shows that it needs you; their
work doesn't flip it back. When one finishes, the agent is woken with its
result: the workspace reads busy while it handles that, then idle again, with
the usual chime and notification. Everything a `[bg]` sub-agent starts is opted
out with it: in Claude Code, the background shells it runs (no `ch bg` needed),
even once the sub-agent itself has finished and only its shell is left, and
the background shells a `[bg]` workflow's agents run; in
OpenCode, the sub-agents it spawns. OpenCode 1.x runs sub-agents in the background only
when you set `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true` in its
environment (e.g. from a `before-workspace-opened` plugin hook's `env`). Agents are told about `[bg]` in their system
prompt, and the description shows in their task list, so you can see which
sub-agents were opted out.

When the agent later has to wait for a `[bg]` sub-agent or workflow after all,
it runs `ch ws status set busy` before ending its turn. Then the workspace stays
**busy** until the next prompt reaches the agent, either that result or your
message. If no `[bg]` work is still running when the turn ends, it goes idle as
usual. Agents are told to do this only when they need nothing from you: a turn
that ends on a question for you goes idle.

An agent that ends its turn on a progress update while its background work runs
on (a lead whose sub-agents are still at work, `[bg]` or not) runs
`ch ws status set busy --notify` instead. The workspace goes **idle** with the
usual chime, halo and notification, so you don't miss the update. Once you have
seen it — the halo's rule: shown while the window has focus — and switch to
another workspace, it reads **busy** until the next prompt reaches the agent,
just as with `ch ws status set busy`. It stays idle while you are on it, so you
can read and answer. If the background work finishes before you look, the
agent is woken with the result as usual, and the update stays in its terminal.
If no background work is left when the turn ends, it goes idle as usual.

Claude Code stops an idle session's background commands (a Docker build, a
dev server) when the system is critically low on memory, and tells the agent not
to restart them. To keep them running, set
`claude.stop-bg-shells-on-low-memory` to `false` (settings dialog, group
**claude**). It applies to agents started or restarted afterwards.

### Processes

CodeHydra can show what is running in each workspace — the dev server an agent
left behind, a watcher, a build — with its CPU, memory and listening ports.

A process belongs to the workspace that started it. Every terminal and agent
of a workspace carries `_CH_WORKSPACE` (the workspace's ref) in its
environment, and everything they start inherits it — so a shell that `cd`s out
of the worktree, or a build an agent runs in another workspace's directory,
stays with the workspace it came from. A process without it belongs to a
workspace when its working directory is inside the worktree, or when it was
started by one that belongs: a `pnpm dev` brings its whole tree along, even
after it changes directory. A workspace's editor extension host — which runs
its extensions and their language servers — belongs to it too, once
CodeHydra's own extension in it has connected.
CPU is percent of the whole machine over the last few seconds, from `0%` to
`100%` (every core busy): on 16 cores, a build keeping two of them busy reads
`13%`. A load too small to round up reads `<1%`.

There are two ways to look:

- **The process summary** in the sidebar (see [The sidebar](#the-sidebar)):
  every workspace's total at a glance, and in the bar above the footer all of
  CodeHydra — as one total, split into workspaces, code server and CodeHydra,
  or as a tree of every process.
  CodeHydra's own processes — its window, the editor server — belong to no
  workspace; they count only there.
- **`ch ws processes`** (MCP `workspace_list_processes`) prints a workspace's
  processes as a JSON tree, for an agent checking what it left running.

To stop one of a workspace's processes, use its terminal, or the **×** on its
row in the sidebar's process tree, which stops it and everything it started.
CodeHydra's own processes cannot be stopped there. Hibernating or deleting
the workspace stops everything in it — every process the workspace
started, by the rules above, wherever it runs now: a dev server left running
in the background, a program started from one of its terminals. Deleting also
stops any other process whose working directory is inside the worktree, since
the directory is going away; hibernating leaves those alone. Processes that
other users or the system own (and, on Windows, elevated ones) cannot be inspected, and are
missing from the list.

On Windows, CodeHydra keeps typing in terminals responsive when the machine is
overloaded — say, several agents running builds on every core at once. The
processes a keystroke passes through (CodeHydra's window, the IDE server, the
terminals and their shells, the agents) run at above-normal priority; what you
or an agent start from a terminal (builds, dev servers) stays at normal
priority and gets no head start over other work. Programs you run
interactively inside a terminal shell (a REPL, an editor) are started by the
shell, so they run at normal priority too. Turn it off with
`terminal.priority-boost` (applies after a restart).

### Statistics

CodeHydra records how much time you and your agents spend in each project and
workspace. The **bar chart** in the sidebar's footer shows it; there is no
keyboard shortcut.

- **Your time** is time you were active: a workspace was selected, CodeHydra's
  window had the focus, and you pressed a key, clicked or moved the mouse within
  the last 2 minutes. It counts for the selected workspace, and not at all while
  none is selected. Scrolling alone does not count, and neither does what an
  agent clicks or types in a [browser](#the-browser) tab.
- **Agent time** is the time agents worked, added up over every agent, in all
  workspaces. Sub-agents count one by one: ten of them working side by side for
  an hour are 10 hours, and so is an agent's own turn on top while it runs. Only
  time in which the workspace is [busy](#agent-status) counts, so not a `[bg]`
  sub-agent working on beside an idle one.
- **Agent busy** is the time at least one workspace was busy: the same hour is 1 hour.
- **Shell only** is the part of the busy time in which no agent worked: its
  turn was over and only background shells or monitors, such as a wait for CI,
  kept the workspace busy. It is not agent time, but agent busy includes it. It
  adds up over workspaces: two waiting for the same hour are 2 hours. Claude
  only, and not what runs through `ch bg`, which keeps no workspace busy.
  Versions without this figure recorded such waits as one agent working, and
  those stay agent time.

Pick a project and a time range at the top: today, 7, 30 or 90 days, 1 year, all
time, or your own dates. Everything below covers just that:

- **Activity**: small squares, shaded by how much of one of the four
  times above falls into each. A row is a day, or a weekday with the weeks side by
  side for more than 7 days. The longer the range, the more time a square covers,
  from half an hour to a day; hover one to see which.
- **Time per day**, or per week for more than 60 days: the four times side by side.
- **Projects and workspaces**: the times of each. Open a project to see its
  workspaces, deleted ones included. More than 10 are grouped by the year they
  were created in; a year with more than 10 by month, and a month with more than
  10 by day. A workspace older than the statistics counts from the day it was
  first recorded.
- **Workspace lifecycle**: how many were created and deleted, how long deleted
  ones typically lived, and how much of the time workspaces were hibernated.

Days are days of your computer's clock, and [Scratch](#scratch) counts like any
other project. The numbers are approximate. When the computer sleeps or CodeHydra
crashes, a running period ends at the last time CodeHydra noted that it was
running (once a minute). A new workspace with the name of a deleted one is counted
separately.

Recording is always on and starts with the first version that has it. What is
recorded: when you became active and inactive, when an agent became busy and
idle and how many worked, when a workspace was created, deleted, hibernated and woken, and the names
of the project and workspace. Never what you typed or clicked. It is kept forever
in `stats.db` in CodeHydra's data directory, stays on your computer, and is not
part of telemetry or bug reports. To start over, quit CodeHydra and delete that
file.

From a shell, or for an agent:

```sh
ch stats summary                          # the last 30 days, all projects
ch stats summary --range 90d --by week --project my-app
ch stats events --from 2026-12-01 --to 2026-12-07   # the recorded events
```

`ch stats summary` gives the numbers of the dialog, in minutes; `--by hour|day|week`
sets what one row of the series covers. `ch stats events` lists what was recorded,
by default today; `agents` is how many agents worked from then on (0: only background shells or monitors), and `estimated` marks an end that sleep or a crash left unknown.
Both take `--range today|7d|30d|90d|1y|all`, or `--from` and `--to` (dates, both
included), and `--project` and `--workspace`, which may name closed projects and
deleted workspaces.

## Configuration

CodeHydra works out of the box, but most behavior is configurable. Every
setting is a dot-separated key. Launching CodeHydra with `--help` prints them
all with their defaults and valid values, then exits.

### The settings dialog

Open it with the gear in the sidebar header (or <kbd>Alt</kbd>+<kbd>X</kbd>
then <kbd>S</kbd>). Keys are grouped by their first segment; dotless keys are
under **General**.

- Edits are buffered: **Save**, **Save & Restart** (saves, then relaunches) or
  **Cancel** (or <kbd>Escape</kbd>). Save is disabled while a field is invalid.
- To search, just start typing (or press <kbd>Ctrl</kbd>+<kbd>F</kbd> /
  <kbd>Cmd</kbd>+<kbd>F</kbd>, which also works inside a text field): a search
  box appears and only matching settings stay visible. Every word must appear in
  the setting's name, description or options, or in its group's name — typing a
  group name shows the whole group. Hidden settings keep your unsaved edits.
  <kbd>Escape</kbd> clears the search; a second <kbd>Escape</kbd> cancels.
- A key that only takes effect after a restart says **Restart to apply** once
  changed; the others apply at once.
- A key set by an env var or CLI flag carries an `env` / `cli` badge: saving it
  applies now, but the override wins again at the next start.
- Each changed key has a reset button, and **Reset all to defaults** resets
  everything. Resetting removes the key from `config.json`.

### Where settings come from

The same keys work in three places, highest precedence first:

| Source      | Example                |
| ----------- | ---------------------- |
| CLI flag    | `--log.level=debug`    |
| Env var     | `CH_LOG__LEVEL=debug`  |
| config.json | `"log.level": "debug"` |

- An env var is the key with a `CH_` prefix, `.` turned into `__` and `-` into
  `_`, upper-cased.
- A CLI flag also takes `--key value`, and a bare `--key` means `true`.
  Booleans accept `true`/`false`/`1`/`0`. `--key=@path` reads the value from a
  file (one trailing newline stripped; `@@` for a value that really starts with
  `@`) — the only way to give a multi-line value on the command line.
- An invalid value from any source stops CodeHydra at startup with an error and
  the `--help` text. Unknown keys are ignored (and dropped from `config.json`);
  a `config.json` that is not valid JSON is renamed to `config.json.broken` and
  defaults are used.

`config.json` lives in your CodeHydra home, `~/.codehydra/`
(`%USERPROFILE%\.codehydra\` on Windows), the one folder for what you write
yourself — settings and your [plugins](#plugins) — the same place on every
platform, so it can live in your dotfiles.

What the app writes lives in the data directory: `state.json` (what the app
itself remembers: which plugins are enabled (`plugins.state`), which projects hide hibernated workspaces, tracked
automations, a dismissed update, the workspaces folder in use),
`session.json` and `ready.json` (while the app runs: how `ch` finds it and knows
it has started, deleted when it quits), `launch.json` (how `ch` starts it) and
the `logs/` folder (plugin run logs are in `logs/plugins/`, wakeup script run
logs in `logs/wakeup/`):

- **Linux**: `~/.local/share/codehydra/`
- **macOS**: `~/Library/Application Support/Codehydra/`
- **Windows**: `%LOCALAPPDATA%\Codehydra\`

### From a shell or an agent

`ch config` reads and writes the **running** app's settings exactly as the
dialog does (MCP: `config_list`, `config_get`, `config_set`, `config_reset`).
`ch config list` is the reference for every setting: its current value,
default, where the value comes from, whether it applies live or after a
restart, its valid values and what it does.

```sh
ch config list                      # every setting, with its description
ch config get log.level
ch config set sidebar.width 300     # values are strings, parsed like a CLI flag
ch config set version.claude ""     # empty clears a key that accepts null
ch config reset sidebar.width       # back to the default
```

An unknown key exits with 6, an invalid value with 2, and no running app with 3.

### Where workspaces live

Worktrees and cloned repositories live in the data directory by default. To
keep them elsewhere — for example on a Windows Dev Drive — use **Change…** on
the `paths` → `workspaces` row of the settings dialog, which shows the folder in
use. Only source code moves there: binaries, logs and `state.json` stay in the
data directory, and settings in your CodeHydra home.

**Change…** asks for the new folder (type it, or **Browse…**; empty means the
data directory), then **Migrate…** checks it: it must be empty, writable, and
not inside a project or CodeHydra's own folders. A confirmation names what
happens next and warns about workspaces whose agents are still working.
**Migrate and restart** closes CodeHydra and starts it again, and the migration
runs on the starting screen before anything opens:

- Cloned repositories move to the new folder. Existing workspaces are not
  moved: they stay in the old folder and remain in the sidebar as ordinary
  workspaces, with their agent conversations and editor state, whatever branch
  is later checked out in them. New workspaces are created in the new folder.
- If the folder can no longer be used, or a step fails (the migration is then
  undone), you can **Retry**, **Continue with current folder**, or **Quit**.
  Quitting keeps the request, so the next start tries again; so does a start
  after a crash in the middle of it.

If the folder in use cannot be read at start — typically a Dev Drive, external
or network drive that is not attached — the starting screen says so before
anything opens. Attach it and **Retry**, or **Quit**. **Continue without it**
starts anyway: projects cloned into that folder do not open and its workspaces
are not listed until CodeHydra starts with the folder available; nothing is
deleted or forgotten.

The folder in use is not a setting: `ch config` does not list it, and it
changes only through a migration. Earlier versions had a `paths.workspaces`
setting; the first start of this version takes it over, and runs a change of
it that was never applied as a migration.

Earlier versions marked the workspaces a migration left behind with an
`external` tag. The first start of this version removes that tag from them;
they stay listed, now on any branch.

### Secrets from a password manager

A repository's secrets — API tokens, database passwords — can come from your
password manager instead of a file. Enter its command line under
**secrets → command** in the settings dialog (key `secrets.command`); empty
means none. The field suggests the command lines that have worked before.

Every such tool starts a command with the secrets added to its environment, so
the setting is the part before that command, for example:

| Password manager | Command line                                                   |
| ---------------- | -------------------------------------------------------------- |
| 1Password        | `op run --env-file .env.tpl --`                                |
| Doppler          | `doppler run --`                                               |
| Infisical        | `infisical run --`                                             |
| Heylogin         | `uvx heyl run --project ${CH_GIT_SERVER}/${CH_GIT_PROJECT} --` |

The tool must run the command it is handed as it is, not through a shell:
Bitwarden's `bws run` does not work. Which secrets apply is the repository's
business: the command reads a file in the worktree (1Password's `.env.tpl`,
with `op://` references), or names the vault by the repository:

- `CH_GIT_SERVER` — the server of the repository's `origin`, e.g. `github.com`
  (with a port when it is not the default);
- `CH_GIT_PROJECT` — its path there, e.g. `org/repo`.

Both are lower-cased, as CodeHydra names projects. `${NAME}` in the command
line is replaced by CodeHydra itself, the same on every system, and so is the
quoting: the line is split at spaces, `"…"` or `'…'` keep spaces together, and
a backslash is literal (inside `"…"`, `\"` is a quote). No shell runs it.

The tool runs with `ch` on its `PATH`, so a wrapper script of yours can call it.
A change the tool makes to `PATH` itself is not taken over: launchers such as
`uvx` put their own folder on it, which is not a secret.

The tool gets no input: a prompt (a login, an extra password) fails at once
instead of waiting for an answer, so unlock your password manager beforehand
or let it unlock through its desktop app. While it runs for a workspace that
is opening, the loading panel offers **Cancel**; for a workspace being
removed, the deletion panel does. Workspaces you are not looking at share one
**Loading secrets (…)** sidebar notification, shown once a run has taken about
a second and a half. It names the workspaces, and its Cancel stops the tool for
all workspaces that are opening. The **Loading workspace...** screen at start
shows one such line, too.

When secrets are needed in several places at once — many workspaces opening, or
automations beside them — the tool first runs for one of them alone, so it asks
you to unlock it only once. When that works, it runs for the others in
parallel; when it fails, it does not run for them.

**When secrets are fetched** — every time they are needed, never kept:

- when a workspace opens: on creation, when CodeHydra starts or a project is
  opened, and when it wakes from hibernation. One fetch per open serves the
  workspace's environment — the agent and every command it runs, and the
  editor's terminals, as a [`before-workspace-opened`](#before-workspace-opened)
  `env` does — and that open's plugin hooks;
- just before every run of a [repository's automation](#repository-automations),
  in its default branch's checkout, and every poll of a
  [wakeup script](#wakeups). The fetch counts towards that run's
  `poll.timeout`, and so does waiting for another run of the tool (see above):
  when the time is up, the script is skipped until the next poll. Scripts that
  need no secrets do not wait;
- once for a deletion's `before-worktree-deleted` hooks, and once for the
  `on-workspace-opened` hooks after each open.

What a fetch returns is used for that one thing and dropped; it is never written
to a file nor to the workspace's metadata. A workspace's environment stays in
memory while it is open, as every workspace environment does, and is gone when
it closes or hibernates. Your own automations — no repository — get no secrets.
A plugin's own [settings](#plugin-settings) win over a secret of the same name;
a `before-workspace-opened` `env` cannot replace one (it is dropped, with a
warning in the log).

A repository with no `origin` remote (or one that is a local path) gets
neither the variables nor secrets, and nothing runs. With no command, the
variables are still set.

**When it fails** — the tool exits with an error, cannot be started, does not
run the command it was handed, takes over 2 minutes, or you cancel it — a
**Secrets for … could not be loaded** notification shows the tool's error, and
CodeHydra stops asking it, so one broken password manager does not hold up
every workspace that opens after it:

- workspaces open without secrets, and their sidebar row shows a crossed-out
  key at the end of its first line (its tooltip says why). Click it to try
  again — the notification closes — and when the secrets load, the
  workspace is reopened with them — hibernated and woken, so its agent and
  terminals start over — and new workspaces get secrets again;
- repository automations and wakeup scripts are skipped — not run, and not
  reported as failing — until the secrets load again. An automation with a
  `schedule` stays due, and runs at the first poll after that.

The tool is asked again after a successful retry, after a restart, or when the
setting changes. The log records only how the tool failed (its exit code),
never what it printed.

A change of the setting applies to the next fetch: an open workspace keeps its
environment until it is reopened (hibernate and wake it, or restart).

## Plugins

A plugin is your own script — or a repository's — attached to CodeHydra. A
plugin can contribute:

- **hooks**: scripts run at a few points in a workspace's life — set a new
  worktree up, give a workspace its environment each time it opens, refuse to
  delete one, or hear that one was opened;
- **automations**: scripts run on a timer, whose output creates workspaces —
  for example one per pull request that requests your review — or runs other
  actions (hibernate, wake, notify, …).

### Where plugins live

| Where                                                                  | Whose            | Applies to    | Contributes           | Runs                               |
| ---------------------------------------------------------------------- | ---------------- | ------------- | --------------------- | ---------------------------------- |
| `~/.codehydra/plugins/` (Windows: `%USERPROFILE%\.codehydra\plugins\`) | yours            | every project | hooks and automations | right away (enabled)               |
| another folder, listed in [`plugins.config`](#plugin-sources)          | yours            | every project | hooks and automations | right away (enabled)               |
| a git repository, listed in [`plugins.config`](#plugin-sources)        | yours            | every project | hooks and automations | right away (enabled)               |
| `.codehydra/plugins/` in a repository                                  | the repository's | that project  | hooks and automations | once trusted (see [Trust](#trust)) |

In each, a plugin is **one YAML file**, `<name>.yaml`, or **a folder**
holding `plugin.yaml` and whatever files its scripts use. The file or folder
name is the plugin's name (letters, digits, `.`, `-` and `_`); there is no name
key. Other files in the plugins folder are ignored; a folder without
`plugin.yaml`, or a name used by both a file and a folder, is reported as a
problem.

A plugin is named `<type>:<entry>:<name>`, after where it comes from:

| Name                   | A plugin…                                                       |
| ---------------------- | --------------------------------------------------------------- |
| `local:default:github` | in `~/.codehydra/plugins/`                                      |
| `local:work:jira`      | in the folder the `plugins.config` entry `work` lists           |
| `remote:acme:deploy`   | in the git repository the `plugins.config` entry `acme` lists   |
| `project:my-app:setup` | in the `.codehydra/plugins/` of the project `my-app`'s worktree |

A repository's plugins take its project's name, its folder's name. Two open
projects can share one; inside a workspace, `project:<name>:<plugin>` means
that workspace's project, and elsewhere `ch plugin enable|disable` asks you to
say which with `--workspace`.

A repository's plugin is laid out like any other, and one file can hold both
hooks and automations, but the two are read from different checkouts of it:

- **Hooks** are read from the **worktree**, so they must be committed on the
  branch the worktree checks out. They run as they are in the worktree at that
  moment, uncommitted edits included — so an agent in the workspace can change
  what `before-worktree-deleted` does.
- **Automations** are read from the project's **default branch**, the one new
  workspaces fork from (see [Repository automations](#repository-automations)).
  An `automations:` section in a worktree does nothing until it is merged there.

Plugins are read each time they would run, so an edit takes effect the next
time without a restart.

### Plugin sources

`plugins.config` lists where else your plugins come from — more folders, and
git repositories — and gives the plugins' [settings](#plugin-settings) their
values. It is one setting holding YAML, edited as text in the settings dialog
(or with `ch config set plugins.config`, or `ch plugin add|remove`). Each key
names an entry; its `type` (default `local`) says what kind:

```yaml
default: # ~/.codehydra/plugins — always there; listed only to configure it
  config:
    github: { token: ghp_xxx }
work: # another folder of plugins
  path: ~/work/ch-plugins
acme: # a git repository of plugins
  type: remote
  url: git@github.com:acme/ch-plugins.git
  ref: main # branch, tag or commit; default: its default branch
  path: plugins # the folder in the repository that holds them; default: its root
  config:
    deploy: { region: us } # values for remote:acme:deploy's settings
my-app: # a repository's own .codehydra/plugins
  type: project
  project: my-app # name, path or origin; default: the entry's key
  config:
    setup: { db-url: "postgres://127.0.0.1/dev" }
```

- **Every source is laid out like `~/.codehydra/plugins/`**: one file or one
  folder per plugin. Their plugins run after `~/.codehydra/plugins/`'s, in the
  order the entries are written.
- A `local` entry's `path` is absolute or starts with `~`. A `project` entry
  adds no plugins — a repository's come from its worktree — it only gives them
  values. One naming a project that is not open waits for it to open; two
  naming one project, or one whose name several open projects share, is
  reported and neither is used (name it by path or origin instead).
- The schema is strict, like a manifest's: an unknown key, a relative folder or
  a duplicate name is refused when you set it, saying why.
- `plugins.config` can hold tokens, so a bug report never includes it (it shows
  as `<omitted>`); it is written to `config.json` as is.

**A git repository** is cloned into
`<data directory>/plugins/remotes/<entry>-<hash>/`, with your own git — your SSH
keys and credential helpers, as for a project cloned from a URL. There is no
terminal to type a password into, so a private repository needs credentials git
can find on its own. Its plugins are read from a checkout of the commit its
`ref` names:

- It is **fetched when CodeHydra starts** (in the background), when the entry
  is added or its `ref` changes, and when you run `ch plugin update` (which,
  without a name, also fetches your open projects, for their
  [automations](#repository-automations)). Never
  otherwise: plugins do not change under you mid-session. A commit `ref` is
  never fetched again once it is there.
- A fetch that lands a new commit checks it out beside the old one and
  switches to it; a script already running finishes in the checkout it started
  in. Nothing is ever changed in place — and a local edit in a checkout is
  gone at the next one.
- Until its first clone finishes a repository contributes nothing; hooks do not
  wait for it. A fetch that fails (offline, no access) leaves the last checkout
  running, and is reported as `remote:<entry> fetch` in `ch plugin errors`.
- Removing the entry removes its plugins at once, and its clone.

```sh
ch plugin add git@github.com:acme/ch-plugins.git --name acme --path plugins
ch plugin add ~/work/ch-plugins       # a folder; named after it unless --name
ch plugin update [acme]               # fetch one repository now, or every one
ch plugin remove acme                 # the entry, its values and its clone
```

`ch plugin add` takes a git URL (`https://…`, `git@host:…`, or `org/repo` for
GitHub) or a folder; a repository is cloned first, and refused if that fails.
`add` and `remove` rewrite `plugins.config` keeping your comments. MCP has the
same as `plugin_add`, `plugin_remove` and `plugin_update`.

### The manifest

```yaml
description: Set up the database # optional
shell: bash # bash (default) | powershell | cmd
platform: [linux, macos] # default: every platform
hooks:
  after-worktree-created: |
    pnpm install >&2
    echo '{"title": "Ready"}'
  before-workspace-opened: '"$CH_PLUGIN_DIR/env.sh"'
automations:
  reviews: "$CH_PLUGIN_DIR/reviews.sh"
```

- A hook's or an automation's value **is** its script, in the document's
  `shell`.
- A manifest may hold several `---`-separated documents. **Every document whose
  `platform` includes the one you are on applies**, in file order — the usual
  split is one document per platform where the scripts differ:

  ```yaml
  hooks:
    after-worktree-created: ./setup.sh
  ---
  platform: windows
  shell: powershell
  hooks:
    before-workspace-opened: '& "$env:CH_PLUGIN_DIR\env.ps1"'
  ```

- Unknown keys are errors, not ignored: a typo — or a section a newer
  CodeHydra adds — is reported and the whole plugin is skipped, so a broken
  edit never half-runs.
- `ch plugin schema` prints the manifest's JSON Schema, with a description for
  every key (`--items`: the format an automation's script prints). Point your editor's YAML schema at it
  (`ch plugin schema > ~/.codehydra/plugin.schema.json`, then a
  `# yaml-language-server: $schema=…` comment at the top of the manifest).

### How scripts run

Every script — hook or automation — is written to a temporary file and run
the way GitHub Actions runs a `run:` step for its shell:

| `shell`      | Runs                                                                                                                       |
| ------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `bash`       | `bash --noprofile --norc -eo pipefail <file>` — a failing command or pipe stops the script                                 |
| `powershell` | `pwsh` if it is on `PATH`, else Windows PowerShell, with `-NoProfile -NonInteractive -ExecutionPolicy Bypass -File <file>` |
| `cmd`        | `cmd /d /s /c <file>`, with `@echo off` first. Windows only                                                                |

- **bash on Windows** is Git Bash: `paths.bash` when set, else the `bash.exe`
  of the Git for Windows whose `git` is on `PATH`, else the usual install
  locations. WSL's `bash` is never used — it sees neither CodeHydra's paths nor
  its environment. Without a Git Bash, a bash script fails, saying so.
  Git Bash runs a file's shebang, so a bundled `./tool.py` works as on Linux.
- A shell that is not available (`cmd` off Windows, PowerShell without `pwsh`)
  fails that script with a message; mark the document's `platform` instead.
- **stdin**: one JSON object, newline-terminated (so `read` works under
  `bash -e`). **stdout**: the result (below). **stderr**: yours, for people.
- **Environment**: CodeHydra's own, with CodeHydra's bin directory first on
  `PATH` — so `ch` works in every script — plus:
  - `CH_PLUGIN_DIR`: the plugin's folder (folder plugins only), to reach the
    files it bundles;
  - `CH_WORKSPACE_DIR`: the worktree, for hooks;
  - `CH_CONFIG_<NAME>`: the values of the plugin's own
    [settings](#plugin-settings) — never another plugin's, nor any
    `CH_CONFIG_*` in CodeHydra's own environment;
  - for a hook, and a repository's automation: `CH_GIT_SERVER`,
    `CH_GIT_PROJECT` and the repository's secrets, when a
    [password manager](#secrets-from-a-password-manager) is set up.
- **Working directory**: the worktree for a hook; the plugin's folder (or the
  plugins folder, for a one-file plugin) for an automation; for a repository's
  automation, CodeHydra's checkout of the project's default branch (see
  [Repository automations](#repository-automations)). From a worktree, `ch` acts
  on that workspace without being told which (`ch ws title`, …).
- **Timeout**: none for a hook (see [Canceling a hook](#canceling-a-hook)); an
  automation's script is killed after `poll.timeout` seconds (default 30).

### Plugin settings

A plugin can declare settings, which you give values in
[`plugins.config`](#plugin-sources) — a token, a region — so the plugin itself
needs no editing, which matters most for one from a git repository:

```yaml
config:
  region:
    type: enum # string | number | boolean | enum
    values: [eu, us] # enum only
    default: eu
    description: Where to deploy
  token:
    type: string
    required: true
    secret: true
```

The values go in `plugins.config`, under the entry the plugin comes from, by
plugin name:

```yaml
acme:
  type: remote
  url: git@github.com:acme/ch-plugins.git
  config:
    deploy: { token: ghp_xxx, region: us }
```

- Every script the plugin runs — hook or automation — gets each setting with a
  value (or a default) as `CH_CONFIG_<NAME>`: upper-cased, `-` turned into
  `_`, `true`/`false` for a boolean. Only in the environment, never in the
  JSON on stdin, so never in a run log.
- A `required` setting with no value, a value of the wrong type or not among an
  enum's `values`, or a value for a setting the plugin does not declare (a
  typo) means the plugin **cannot run**, as with an invalid manifest: it is
  reported, and the other plugins still run. So are values for a plugin the
  entry does not have.
- A manifest whose documents declare one setting twice cannot run either; the
  `config:` sections of the documents that apply on your platform are merged.
- `secret` marks a credential. It is stored as written — `plugins.config` is
  kept out of bug reports whole.
- A repository's plugins get their values from the `type: project` entry
  naming their project.

### Run logs and errors

Every run writes its own log file:
`<data directory>/logs/plugins/<local|remote>/<entry>/<plugin>/<hooks|automations>/<name>/<time>.<ok|failed>.log`
(a repository's plugin: `…/plugins/project/<project>/<plugin>/…`).
It holds the source (the plugin), entry, shell, working directory, times and exit, then the
JSON the script was handed, its stderr and its stdout. The environment is never
written. Per entry the newest ten failed runs and the latest successful one are
kept.

A script's output never reaches CodeHydra's own log, and an error never quotes
it — output can carry credentials an automation inlines. Instead:

- a failed run raises a **Plugin failed** notification naming the plugin, the
  entry and the exit, and pointing to `ch plugin errors`
  (`local:default:github automations.reviews: exit 1 — see ch plugin errors`); a
  plugin that cannot run at all — an invalid manifest, a folder without
  `plugin.yaml`, a setting without its value — raises **Plugin cannot run**.
  There is one notification per failing hook, automation or plugin, raised
  again only when its message changes — not every time it fails again, and not
  after you dismiss it unless the message changes. It **closes by itself** once
  the failure is over: the next successful run, the automation removed, the
  plugin fixed;
- a failure with a run log has an **Open log** button, which opens the newest
  failed run's log in your system's default app and leaves the notification
  up. A plugin that cannot run, or a script that never started, has no log
  and no button;
- `ch plugin errors` lists the same: every plugin that cannot run, and the last
  failed run of each hook and automation (until it next succeeds, or
  CodeHydra restarts), with its log file. `ch plugin errors --all` adds past
  failures after those, newest first, each with `current` false: every
  failed run whose log is still kept — so across restarts — and, since
  CodeHydra started, failures that left no log;
- a hook's stderr and stdout are also shown in the **CodeHydra Plugins** output
  channel of the workspace's editor after it exits, each line tagged with the
  plugin and entry (up to 500 lines are held until the editor is up).

### Managing plugins

```sh
ch plugin list                         # name, enabled/disabled/ask, platforms, checkout, path
ch plugin disable local:default:github # stop running it: hooks and automations
ch plugin enable project:my-app:setup  # trust one of this repository's plugins
ch plugin add|remove|update …          # manage plugins.config's sources (see Plugin sources)
ch plugin errors [--all]               # what is wrong, with run logs; --all adds past failures
ch plugin schema [--items]             # the manifest's JSON Schema, or the items'
ch plugin render <template>            # render piped items through a Liquid template
```

`ch plugin list` run inside a workspace also shows that repository's plugins;
naming one of them needs a workspace too (run it from one, or pass
`--workspace`). A plugin of a git repository shows its checkout — the commit
and when it was fetched, or why the last fetch failed — and a repository not
cloned yet shows as `remote:<entry>:*`, `cloning`. MCP has the same as
`plugin_list`, `plugin_enable`, `plugin_disable`, `plugin_add`,
`plugin_remove`, `plugin_update`, `plugin_errors`, `plugin_schema` and
`plugin_render`.

Plugins were named `local:<name>` and `workspace:<name>` before sources
existed; those names are no longer accepted. What you enabled or disabled
under them carries over.

To stop every plugin at once — hooks and automations — set `plugins.enabled`
to `false` (settings, `ch config set plugins.enabled false`,
`CH_PLUGINS__ENABLED=false`, or `--plugins.enabled=false`); it applies
immediately, and automations resume where they left off when it is turned back
on.

### Hooks

```yaml
hooks:
  after-worktree-created: … # blocking; new worktrees only; may return title, tags
  before-workspace-opened: … # blocking; every open; may return env
  before-worktree-deleted: … # blocking; may refuse the deletion
  on-workspace-opened: … # fire-and-forget; every open; output ignored
```

An entry starting with `on-` reports something that already happened: it is
started and forgotten. Every other entry blocks the operation, and what it
prints matters: one JSON object, or nothing (the same as `{}`). Anything else —
invalid JSON, `null`, an array, an unknown key — is a failed run.

**Several plugins** may define the same entry. They run one after another —
yours first (`~/.codehydra/plugins/`, then each [source](#plugin-sources) in
the order `plugins.config` lists them, each by name), then the repository's by
name, each plugin's documents in file order — and their results combine: `env` variables and `tags` merge,
a later plugin winning for the same name; the last `title` set wins; the first
refusal of a deletion stops the rest. A failed plugin contributes nothing, and
for an open the next one still runs.

Every entry receives this core, plus a field of its own:

```json
{
  "workspaceName": "feature-x",
  "workspacePath": "/home/me/.local/share/codehydra/projects/my-app-1a2b3c4d/workspaces/feature-x",
  "projectPath": "/home/me/src/my-app",
  "workspace": "ch::local::git::/home/me/src/my-app::feature-x",
  "project": "ch::local::git::/home/me/src/my-app",
  "subtitle": "feature-x",
  "details": { "branch": "feature-x", "base": "main" }
}
```

`subtitle` is what the sidebar shows under the workspace's title, and `details`
is what the project's type knows about the workspace, passed on as it is. For a
git project, `subtitle` is the checked-out branch, and `details` holds `branch`
(the checked-out branch) and `base` (the base recorded for the workspace, the
branch it was created from). `subtitle` and `details.branch` are absent on a
detached HEAD; `details.base` is absent when none is recorded, for example for a
worktree adopted when the project was added. None is ever filled in with a
stand-in. Before this, `branch` and `base` were top-level fields: a script that
still reads them gets nothing, which looks like a detached HEAD, so read
`details.branch` and `details.base` instead. On Windows,
`workspacePath` is lower-case with forward slashes (`c:/users/…`). For a
project cloned from a URL, `projectPath` is CodeHydra's bare clone, which has no
working files. `workspace` and `project` are their [refs](#workspace-and-project-refs):
pass them to `ch --workspace` / `--project` to name exactly this workspace or
project.

#### after-worktree-created

Runs once, on a newly created worktree, before the editor and the agent start
— the place for setup work: installing dependencies, copying untracked config.
It does not run when a workspace is reopened (app start, project open), woken
from hibernation, or adopted as an existing worktree when a project is added.
It blocks the workspace opening — the sidebar row shows as loading until it
exits, including while the trust question is open.

Extra input: `"options"` — the [create options](#workspace-options) the
workspace was created with, as given, e.g. `{ "base": "main", "tracking":
"origin/feature-x" }` for a git project (`{}` when none were given). On a new
git worktree `subtitle`, `details.branch` and `details.base` are always
present; `details.base` is the base it was actually created from, the project's
default branch when none was given.

Output — every field optional:

```json
{
  "title": "Feature X",
  "tags": {
    "review": { "color": "#3498db", "description": "Waiting on review" },
    "db": { "label": "🗄" },
    "wip": {}
  }
}
```

- `title` is the sidebar display name; the workspace name stays the identity.
- `tags` are keyed by tag name; `color`, `label` and `description` are optional.
  Each dot-separated part of a tag name must start with a letter and contain
  only letters, digits and `-`, not ending in `-`; at most 59 characters. An
  invalid tag name makes that plugin's whole output invalid: a failed run whose
  message names it, and none of its title or tags are applied.

`title` and `tags` are stored in the workspace's metadata (see
[Workspace metadata](#workspace-metadata)), so they survive a restart like a
title set by hand. `env` is not accepted here: environment
belongs to `before-workspace-opened`.

**Failure is loud but not fatal**: a failed or canceled run raises **Plugin
failed** and the workspace still opens, without what that plugin returned. A
script that never exits leaves the workspace loading until you cancel it.

Copying untracked files from the main checkout:

```yaml
hooks:
  after-worktree-created: |
    input=$(cat)
    project=$(printf '%s' "$input" | jq -r .projectPath)
    for f in .env config/local.yml; do
      if [ -e "$project/$f" ]; then
        mkdir -p "$(dirname "$f")"
        cp "$project/$f" "$f"
      fi
    done
```

#### before-workspace-opened

Runs every time a workspace opens, before its editor and agent start: when it
is created (right after `after-worktree-created`), for every non-hibernated
workspace when CodeHydra starts or a project is opened (adopted worktrees
included), and when a workspace is woken from hibernation. It blocks that
workspace's opening until it exits, including while the trust question is open.

Extra input: `"reopened": true | false` — `false` for a newly created
workspace, `true` for every other open.

Output — optional:

```json
{ "env": { "DATABASE_URL": "postgres://localhost/feature_x" } }
```

`env` (string values) is the workspace's environment. It reaches:

- the agent terminal CodeHydra opens, so Claude Code and the commands it runs
  see it;
- OpenCode's server, so the commands the OpenCode agent runs see it;
- terminals you open in the workspace's editor. A terminal that was already
  open when the workspace opened (for example one restored from the last
  session) does not have it until it is recreated.

A value replaces any variable of the same name in the environment CodeHydra
starts things with; there is no appending, so an `env` that sets `PATH` must
contain the whole path. Keys starting with `_CH_` are CodeHydra's own and are
dropped (a warning is logged), and so are keys the repository's
[secrets](#secrets-from-a-password-manager) already set.

CodeHydra puts `GIT_OPTIONAL_LOCKS=0` in the same places, plugin or no plugin,
so `git status` there never takes `index.lock` — one killed mid-way cannot
leave a stale lock behind. (The editor's Source Control view already runs `git
status` that way. `git diff` against the working tree still takes the lock
briefly whatever the setting, and skips it when it is held.) It is a default:
an `env` that sets `GIT_OPTIONAL_LOCKS` wins, and so does a value already in
the environment CodeHydra was started with.

It also sets `_CH_WORKSPACE` to the workspace's ref, so every terminal (and
everything started from one) names its workspace — that is how the
[process monitor](#processes) keeps a shell that has `cd`ed elsewhere.

The environment is held in memory only: it is never written to a file, and
nothing of it survives a restart or a hibernation — which is why this hook runs
on every open, and why it suits short-lived values such as a freshly minted
token. When it changes between opens, the new values apply from that open on.

**Failure is loud but not fatal**, as for `after-worktree-created`: the
workspace opens without that plugin's environment. A script that never exits
leaves the workspace unopened (a new one keeps loading) until you cancel it.

#### before-worktree-deleted

The last gate before the worktree is removed. By the time it runs the workspace
is shut down — terminals killed, agent server stopped, editor closed — and it
has its own row on the deletion progress panel. It also runs when closing a
project with "remove all" confirmed. It does not run when closing a project
leaves the worktrees on disk, and not for a forced deletion.

Extra input: `"options"` — the [delete options](#workspace-options) the
deletion runs with, defaults filled in: for a git project `{ "keepBranch": true
| false }` (the user's choice in the delete dialog, or the caller's).
`subtitle` and `details` are absent when CodeHydra does not know them.

To refuse, exit **0** and print:

```json
{ "blocked": true, "reason": "Deployment lock held by CI run #4821" }
```

Printing nothing, or `{}`, allows the deletion. `{"reason": "…"}` without
`"blocked": true` also allows it; `{"blocked": true}` without a reason shows
"blocked".

A **non-zero exit**, invalid output or a cancel means the script broke. That
stops the deletion too — the gate fails closed — and the progress row names
the plugin and the exit and points to `ch plugin errors`, rather than a
refusal.

Either way the deletion stops before the worktree is removed and the reason
appears on the progress row, with **Retry** and **Dismiss**. Neither keeps the
workspace: Retry runs the whole deletion again (trust question included, unless
answered for good); Dismiss force-deletes, skipping hooks, and keeps the branch
if you chose to keep it. **Escape on the failed panel means Dismiss.** These
buttons appear once the script has exited; while it runs, the panel offers
**Cancel** instead, which stops it (see [Canceling a hook](#canceling-a-hook))
and leads to Retry and Dismiss.

When closing a project with "remove all", a refused deletion does not stop the
project from closing; that worktree stays on disk.

#### on-workspace-opened

Started after a workspace is open — its editor and agent already running, so
it cannot prepare anything for them; use `before-workspace-opened` for that —
and forgotten immediately. Nothing waits for it and its stdout is not read. A
failure still raises **Plugin failed**. It cannot be canceled from CodeHydra.

It runs on the same opens as `before-workspace-opened`: creation, app start,
project open (adopted worktrees included) and wake. Extra input:
`"reopened": true | false` tells these apart, so a script that registers
workspaces with something external can skip reopens, while one that re-warms a
cache will not.

#### Canceling a hook

A blocking hook has no timeout, so while one runs CodeHydra offers **Cancel**
for it, naming the entry and the plugin:

- `after-worktree-created` and `before-workspace-opened`: on the
  **Loading workspace...** screen — while CodeHydra starts (until every
  project has listed its workspaces), one Cancel per running script, each
  naming its workspace; after that, on the loading panel of the workspace you
  are looking at. A script of a workspace you are not looking at (a background
  creation, a wake, a workspace of a project being opened, at start too) gets
  a sidebar notification with Cancel once it has run for about a second and a
  half. (A password manager's runs [share one](#secrets-from-a-password-manager).)
- `before-worktree-deleted`: on the deletion progress panel, below the
  row.

Cancel kills the script and everything it started (on Linux and macOS SIGTERM,
then SIGKILL for whatever is still running a second later; on Windows the whole
process tree at once) and counts as that run failing, with the entry's usual
consequence: an open goes on without what it would have returned, and a
deletion stops with Retry and Dismiss. Cancel is not offered while the trust
question is open.

Quitting CodeHydra first lets deletions already running finish, for up to 30
seconds, their `before-worktree-deleted` hooks included, and workspaces that are
opening, for up to 5 seconds, their hooks included. Then it cancels every
hook still running, `on-` entries included, the same way, and starts no new
ones — a hook never outlives the app. A deletion whose gate was canceled by the
quit stays undone; the workspace is still there on the next start.

### Trust

A repository's plugins are code from that repository, so the first time one
would run for a project, CodeHydra asks — one question per project, listing
every plugin of the repository not yet answered for, each with a checkbox
(checked):

> **Run this repository's plugins?** "my-app" ships CodeHydra plugins. Running
> them executes scripts from the repository on your machine.
>
> ☑ setup ☑ deploy-gate
>
> Buttons: **Remember**, **Just this time**

- **Remember** enables the checked plugins and disables the unchecked ones for
  the project, for good. **Just this time** runs the checked ones this once and
  remembers nothing, so the question comes back the next time a plugin would
  run.
- A plugin the repository adds later is asked about on its own.
- While the question is open, the operation waits and the workspace's sidebar
  row turns green — during `after-worktree-created` that is the placeholder row
  of the workspace being created. Every hook waiting on it gets the same
  answer.
- The question is asked whatever triggered the hook — the UI, `ch ws delete`,
  an automation. An unchecked or disabled `before-worktree-deleted` lets the
  deletion proceed without that gate.
- One answer covers all a plugin contributes, hooks and automations alike. A
  plugin you enabled for its hooks also runs any automations it has on the
  default branch, then or added later, without asking again.
- A repository's automations are asked about too, and never make a poll wait:
  they are skipped until you answer. For them **Just this time** lasts until
  CodeHydra restarts, and closing the question or unchecking a plugin means no
  until then.
- A repository with no plugins is never asked anything.
- Change an answer with `ch plugin enable|disable project:<project>:<name>`.
  Your own plugins — local folders and git repositories you listed — are never
  asked about; `ch plugin disable local:default:<name>` (or
  `remote:<entry>:<name>`, …) stops one. An update of a git repository is not
  asked about either: you chose to follow its `ref`; pin a commit to choose
  each change yourself.
- A project's Always or Never for the repository hooks CodeHydra ran before
  plugins still stands for its plugins until they are answered for.

### Automations

An automation is a script a plugin — in `~/.codehydra/plugins/`, another folder,
a git repository or [a repository's own](#repository-automations) — runs every
poll cycle, or [on a schedule](#schedules). Like a hook, its value is the script
itself:

```yaml
automations:
  reviews: "$CH_PLUGIN_DIR/reviews.sh"
```

The script prints a JSON array of **items**. Each item names its `action` and
carries that action's input — the same fields its `ch` command and MCP tool
take — so one script can create workspaces, hibernate others and raise a
notification in the same poll:

```json
[
  { "action": "workspace.create", "project": "org/repo", "name": "pr-7", "prompt": "Review #7" },
  { "action": "workspace.hibernate", "workspace": "pr-3" },
  { "action": "notification.show", "title": "CI failed", "type": "error" }
]
```

The first poll runs at startup, once CodeHydra has opened your projects; after
that, `poll.interval` is the number of seconds between the end of one poll and
the start of the next (default 60, minimum 1; a change applies once the current
wait ends). The same poll runs
[wakeup scripts](#wakeups). Every automation runs each poll, all at
once, and each one's items are acted on as soon as its script ends. The script
gets `{}` on stdin and is killed after `poll.timeout` seconds (default 30). A
failed script, or output that is not a JSON array, skips that automation for the
poll and raises **Plugin failed**. A timeout, or exit 75 (`EX_TEMPFAIL`), is a
temporary failure, such as no network yet: the script runs again at the next poll, whatever its [schedule](#schedules), and **Plugin failed** is raised
only once it has persisted for 10 minutes. A failure is forgotten once the
automation runs cleanly again, or is removed.

`ch plugin schema --items` prints the item format as a JSON Schema, one branch
per action; `ch <command> --help` (`ch ws create --help`, …) describes each
action's fields.

Items are strict: an item with no `action`, an action no automation may run, a
missing field, a value of the wrong type or a field the action does not know
(a typo) is refused. The next item still runs; once the run is done, one
**Plugin failed** names the automation and, for each refused item, its
position, the action and the field. The run is then logged as failed, and the
run log holds the whole output.

#### Schedules

An automation normally runs every poll. To run it less often, give it a
`schedule`: `hourly`, `daily`, `weekly`, `monthly` or `yearly`.

```yaml
automations:
  nightly:
    schedule: daily
    script: ./nightly.sh
  reviews: ./reviews.sh # no schedule: every poll
```

- **It waits that long after each run**, then runs at the next poll. A day,
  month or year is a calendar one in this machine's local time, so `daily`
  keeps its time of day across a daylight-saving change, and `monthly` from
  the 31st runs on the last day of a shorter month.
- **Every automation runs at the first poll after CodeHydra starts**, schedule or
  not. So nothing is missed: a run due while the machine slept happens at the
  first poll after it wakes, and one due while CodeHydra was closed at the first
  poll after it starts. The cost is that a restart runs a `daily` (or
  `yearly`) automation early.
- **A temporary failure does not count as a run:** after a timeout or
  exit 75 the automation runs again at the next poll, and its wait starts once
  a run ends any other way.
- **One run, however long it waited:** after a week asleep, a `daily`
  automation runs once, not seven times.
- **Disabling it does not reset the wait:** enabled again, it runs when its
  wait since the last run is over.
- A schedule can only make an automation run less often than `poll.interval`.
  Any other value makes the manifest invalid; `ch plugin errors` says why.

#### Repository automations

A repository can ship automations in its `.codehydra/plugins/`, in the same
format as any other plugin. They run while the project is open, once
[trusted](#trust), from what is **committed on the project's default branch** —
the branch new workspaces fork from. CodeHydra checks that branch out, detached,
under `<data directory>/plugins/project-automations/`, so there is one version
per project, whatever the worktrees hold, and the script sees the whole
repository as committed there.

- **A change takes effect once merged and fetched.** Each poll follows the
  branch as this machine knows it. CodeHydra fetches a project when it starts,
  on `ch plugin update`, when the new-workspace form opens, when an automation
  creates a workspace, on workspace status and when deleting a workspace. A new
  commit is checked out beside the old one, which goes once no script runs in it
  any more. To try a script before merging it, run it by hand in a workspace.
- **Only when there is something to run.** A default branch without
  `.codehydra/plugins/` gets no checkout.
- **These checkouts are worktrees of your repository**, so `git worktree list`
  shows them. CodeHydra never lists them as workspaces nor offers them for
  adoption. Leave them be: CodeHydra removes each one itself.
- **Its own project by default.** A `workspace.create` item without `project`
  creates in this project, and a bare `workspace` name is looked up in this
  project only. Name another with `project` or `<project>::<name>`. This is a
  convenience, not a limit: a trusted script can do anything you can.
- **What the script gets:** it runs at the root of that checkout, the same for a
  local project and a cloned one, so `script: ./scripts/nightly.sh` runs the
  committed `scripts/nightly.sh`, and `gh` and `git` find the repository. It
  gets `{project, projectPath}` on stdin instead of `{}`: `projectPath` is
  the project's own repository. A folder plugin also finds its files through
  `CH_PLUGIN_DIR`.
- **Closing a project** stops its automations, and what they track is kept: a
  workspace you deleted by hand is not recreated when the project reopens. The
  same holds while its plugin's trust question is unanswered, or answered no
  until restart. Removing an automation from the default branch, or disabling
  its plugin for good, while the project is open forgets what it tracked, as for
  any automation.
- **Settings** come from the project's entry in
  [`plugins.config`](#plugin-sources), the same values its hooks get.

#### Adding and removing automations

```sh
ch plugin automation add reviews --script 'gh pr list …' [--schedule daily] [--shell bash] [--repo]
ch plugin automation remove reviews [--repo]
ch plugin automation list   # each automation: state, schedule, next run, path
```

MCP has the same as `plugin_automation_add`, `plugin_automation_remove` and `plugin_automation_list`.

- **Without `--repo`**, `add` writes `~/.codehydra/plugins/reviews.yaml`, which
  runs from the next poll without asking.
- **With `--repo`**, it writes `.codehydra/plugins/reviews.yaml` in your worktree
  (or `--workspace`'s) and leaves it uncommitted: CodeHydra never commits for
  you. It runs once you have merged it to the default branch and trusted it.
  Outside a workspace, `--repo` is refused.
- `--script` is the script's own text, stored as written. No file is copied, so
  a file it names must be there when it runs.
- `add` refuses a name the folder already has, and an invalid schedule.
- `remove` deletes `<name>.yaml` only if that is all the file holds. A file with
  anything more — hooks, settings, another automation, a `platform` — a folder
  plugin, or an automation from another source is refused, with its path, for you
  to edit by hand. It never deletes a workspace.
- `list` shows what can run: a repository's automation appears once it is on the
  default branch.

#### Creating workspaces

A `workspace.create` item takes `ch ws create`'s fields — `base` and `tracking` are a git
project's [options](#workspace-options), and another type's would go here too:

| Field                                           | Meaning                                                                                                                                                            |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `project`                                       | An open project's name, a local path, or a git URL (or `org/repo`) — opened or cloned if needed. Required, except in [a repository's own](#repository-automations) |
| `name`                                          | Required. Workspace name **and git branch** — must be a valid branch name, so prefer `pr-7` to a title                                                             |
| `base`                                          | Branch to fork from (default: the project's default branch). Only when creating                                                                                    |
| `tracking`                                      | Existing remote branch to check out with upstream set, e.g. `origin/feature-x`, instead of forking `base`                                                          |
| `prompt`                                        | Sent to the new workspace's agent — or, for an event that matches, as a message                                                                                    |
| `agent`, `model`, `permissionMode`, `agentName` | The agent: `claude` or `opencode`, `provider/model`, a Claude permission mode, a named agent                                                                       |
| `stealFocus`                                    | `true` switches to the workspace (default `false`)                                                                                                                 |

and three that only automations have:

| Field      | Meaning                                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------------------------- |
| `event`    | `false` (default): this workspace should exist. `true`: something happened. See below                         |
| `key`      | What a `false` item is remembered by across polls (default: `name`)                                           |
| `metadata` | `title` (sidebar title), `tags` (by name: `{ color, label, description }`) and any other keys (string values) |

Metadata keys must start with a letter and contain only letters, digits and
`-`, and must not be one CodeHydra manages (see
[Workspace metadata](#workspace-metadata)). Every workspace an automation creates or matches also gets
`source: <plugin>/<automation>` in its metadata, and a created one gets the blue
**new** tag.

- **`event: false`** — the item says the workspace _should_ exist. The script
  prints the whole list every poll, and each poll reconciles against it:
  - an item not seen before creates a workspace — or, if a workspace with that
    name already exists in the project, **adopts** it: tracked from then on,
    otherwise untouched (no metadata, wake, focus or prompt);
  - an item already handled is skipped, so deleting its workspace by hand is
    final while the item is still listed;
  - an item that disappears from the list is forgotten once its workspace is
    gone too; if it comes back after that, it is created again.

  "The list" is this automation's `event: false` items of this poll. Nothing is
  ever deleted automatically. Removing the automation, or disabling its plugin,
  forgets everything it tracked.

- **`event: true`** — the item says something _happened_, and fires every time
  it is printed. Nothing is tracked, so the script must not print the same thing
  twice (mark it read, pop a queue, keep its own cursor). `name` is matched
  against the project's workspaces:
  - no match — the workspace is created, as for `event: false`;
  - a match — its metadata is re-applied, then it is woken if hibernated, or
    switched to if `stealFocus`. Its `prompt`, if there is one, then reaches the
    running agent as a [message](#messages-to-a-running-agent), signed
    `CodeHydra · automation <plugin>/<automation>`; an agent terminal you
    closed is reopened for it;
  - a match being deleted — skipped.

  A failed event is logged and dropped; there is no retry.

A clone that fails shows a "Clone failed" notification. A `project` that is
neither an open project's name, an absolute path nor a git URL, or one that
cannot be opened, raises **Plugin failed**. A workspace that cannot be created
(an invalid branch name, a bad `tracking`) shows an error notification too. An
`event: false` item that fails either way is retried every poll.

Example — a workspace per pull request that requests your review, with `jq`
(`gh --jq` takes the same program):

```yaml
automations:
  reviews: |
    gh pr list --repo org/repo --search review-requested:@me \
      --json number,title,url,baseRefName \
      --jq '[.[] | {
        action: "workspace.create", project: "org/repo",
        name: "pr-\(.number)", key: .url, base: .baseRefName,
        metadata: {title: "PR #\(.number): \(.title)", tags: {review: {color: "#4b6de8"}}},
        prompt: "Review pull request #\(.number) \"\(.title)\": \(.url)"
      }]'
```

#### Other actions

These operations can be an item's `action`; each item runs it once, and
nothing is tracked:

`workspace.hibernate`, `workspace.wake`, `workspace.delete`,
`workspace.switch`, `workspace.title`, `workspace.tag.set`,
`workspace.tag.remove`, `metadata.set`, `agent.message`, `agent.open`,
`agent.close`, `agent.restart`, `vscode.notify`, `vscode.status-bar`,
`notification.show`, `notification.close`, `project.open`, `project.close`,
`log`.

An operation that acts on a workspace needs `workspace` (a name, looked up in
every open project, `<project>::<name>`, or a [ref](#workspace-and-project-refs))
and may add `project` to say where to look the name up. No action waits for
you: an item has nobody to hand an answer to.

#### Templates

A script that would rather describe its items as a template than build them
in `jq` can pipe its raw output through `ch plugin render`:

```yaml
automations:
  reviews: |
    gh pr list --repo org/repo --json number,title,url \
      | ch plugin render "$CH_PLUGIN_DIR/reviews.yaml"
```

```yaml
# reviews.yaml — rendered once per input item
action: workspace.create
project: org/repo
name: "pr-{{ number }}"
key: "{{ url }}"
metadata:
  title: "PR #{{ number }}: {{ title }}"
prompt: "{{ body }}"
```

Every string in the template is a Liquid template evaluated against one item
(`{{ user.login }}`, `{{ title | truncate: 60 }}`, `{% if draft %}…{% endif %}`);
every other value — `stealFocus: true`, a number, a list — is kept as written.
A field whose string renders empty is left out, so `prompt: "{{ body }}"` for an
item without a body means no prompt. Input that is not a JSON array fails the
render, so a command that failed and printed nothing is not taken for an empty
list. MCP has the same as `plugin_render`.

## Agents

Each workspace runs one coding agent — Claude Code or OpenCode, chosen by the
`agent` setting or per workspace when you create it — in a terminal tab of its
editor. The agent is recorded in the workspace when it first opens, so changing
the `agent` setting applies to new workspaces only.

### Keys in the agent terminal

The editor's shortcuts work while the agent terminal has focus — <kbd>Ctrl+Shift+E</kbd>
opens the Explorer, <kbd>Ctrl+Shift+G</kbd> Source Control, and so on. Keys the
editor has no shortcut for go to the agent as usual.

A few keys an agent may want would otherwise reach the editor or arrive
without their modifiers. The `terminal.forward` setting lists the ones the
agent terminal sends to the agent instead. It defaults to the agents' keys that
no editor shortcut needs: <kbd>Shift+Enter</kbd> and <kbd>Ctrl+Enter</kbd> (a
new line in the prompt, or Claude Code's "send now"), <kbd>Ctrl+Shift+A</kbd>
(OpenCode: select to the start of the line) and <kbd>Shift+Space</kbd> (Claude
Code: page up in the diff view). Add a key to hand it to the agent — for
example <kbd>Ctrl+Shift+D</kbd>, OpenCode's "delete line" — and that key stops
running its editor shortcut while the agent terminal has focus. It applies to
terminals in the editor area, where the agent terminal opens; terminals in the
panel are never affected.

The keys that can be listed are <kbd>Shift+Enter</kbd>, <kbd>Ctrl+Enter</kbd>,
<kbd>Ctrl+Shift+Enter</kbd>, <kbd>Shift+Space</kbd>, <kbd>Ctrl+Tab</kbd>,
<kbd>Ctrl+Shift+Tab</kbd> and <kbd>Ctrl+Shift+A</kbd> to <kbd>Z</kbd>; the
settings dialog offers them as a list. A change applies to a workspace the next
time it opens: restart CodeHydra, or hibernate and wake the workspace.

### Which agent binary runs

Both agents follow the same rules, decided once at startup:

1. **`version.claude` / `version.opencode` set** — CodeHydra downloads that
   version (once) and runs it, even when the agent is installed on your
   system. The value is an exact version (`2.1.274`) or a channel that is
   looked up again at every start: `latest` or `stable` for Claude Code,
   `latest` for OpenCode. For OpenCode, 1.x and 2.x versions both work —
   they have different server APIs, and CodeHydra speaks whichever the
   binary runs (an exact `2.1.4` pin pulls OpenCode 2 from its npm package,
   since 2.x ships no GitHub release binaries). Any string is accepted; one
   that names no release, or another OpenCode major, shows up as a failed
   download on the setup screen.
2. **Installed on your system** — with the key unset (the default), the first
   `claude` / `opencode` on CodeHydra's `PATH` whose `--version` runs a
   version CodeHydra can talk to is used. CodeHydra sees the `PATH` it was
   started with, which for an app launched from the desktop may lack
   directories your shell adds; then it downloads its own copy instead.
   Installing or removing the agent takes effect at the next start.
3. **Otherwise** — CodeHydra downloads the latest release (Claude Code's
   `stable` channel, OpenCode's latest GitHub release — 2.x today, or
   whichever major upstream marks latest) and checks again for a
   newer one at every start.

Downloads land in the data directory (`claude/<version>/`,
`opencode/<version>/`); Claude Code's is checked against the release's
SHA-256. When nothing usable is there yet, the setup screen downloads before
the app opens (with Retry / Quit if it fails). When a newer release appears
while an older download works, CodeHydra starts with the older one and
downloads the newer one in the background: workspaces opened after it lands
use it, running ones keep theirs until restarted. Offline, the newest download
already there is used. Older versions are deleted at the next start. A binary
CodeHydra downloaded has its own self-update turned off (CodeHydra updates
it); a system install is left alone.

`codehydra --download-binaries` downloads the editor and both agents (the
configured version, else the latest) whatever is installed, then exits without
opening a window — for preparing an offline machine or a CI cache.

### Claude Code

The agent terminal runs `ch claude`, which starts the `claude` chosen above
with CodeHydra's additions: its status
hooks, the CodeHydra MCP server, the system prompt below,
`--allow-dangerously-skip-permissions` (so bypass mode is available through
Shift+Tab, not switched on), and `--disallowedTools=Artifact` (see
[Pages and browsers](#pages-and-browsers)). It resumes the workspace's last conversation
(`--continue`) unless the workspace is new, in the permission mode that
conversation was last in — the one chosen at creation, or one you switched to
with Shift+Tab — across reopening the agent terminal, hibernation and app
restarts. CodeHydra learns a switch from the agent's next hook (prompt, tool
call or turn end).

Claude Code 2.1.63 or newer is needed: its status hooks are HTTP hooks that
report straight to CodeHydra, which older versions do not have. With an older
system install, the workspace's status does not follow the agent. If a status
report cannot reach CodeHydra, Claude Code shows a "hook error" line; it does
no harm.

### OpenCode

CodeHydra runs one `opencode serve` per workspace, with the `opencode` chosen
above, and the agent terminal attaches to it with the same binary. Which server
API that binary speaks — OpenCode 1.x or 2.x — is decided by its version, and
everything adapts with it (a 2.x server gets a password CodeHydra generates,
which keeps other programs on your machine off it; the agent terminal and the
commands the agent runs can see it). The status
shows **None** until the terminal has attached.

### Starting, closing and restarting

In the editor's command palette: **CodeHydra: Open Agent**, **Close Agent**,
**Restart Agent Server** (or `ch ws agent open|close|restart`, or the MCP
tools).

- **Open** focuses the agent terminal, starting it if it is closed.
- **Close** stops the agent; its terminal stays closed after a restart or
  wake until you open it again. The terminal also closes when the agent exits.
- **Restart** restarts OpenCode's server. For Claude Code there is no server:
  it regenerates CodeHydra's config files and resets status tracking, but does
  not restart a running `claude`.

### Initial prompts

A prompt given when a workspace is created — in the New workspace form, with
`ch ws create … --prompt`, by `workspace_create` from another agent, or by an
[automation](#automations) — is sent once, when the agent
first starts; the workspace does not wait for the work it starts. If CodeHydra
quits before the agent takes it over, it is sent on the next start. With it you
can choose `--agent claude|opencode`, `--model`
(OpenCode: `provider/model`), `--permission-mode` (Claude Code, e.g. `plan`)
and `--agent-name`; these need `--agent`. A [scratch](#scratch) workspace taken
from the background gets its prompt as a message instead.

### Messages to a running agent

A message reaches an agent that is **already running**, the way one Claude
Code session messages another. An initial prompt only reaches it at launch.
Send one with `ch ws agent message <text>` (`-` reads the text from standard
input), the `workspace_send_agent_message` MCP tool or the CodeHydra API.
[Automations](#automations) in `events` mode use it for the
prompt of a workspace that already exists.

```sh
ch ws agent message "main is green again — rebase when you are done"
git log -3 | ch ws agent message --workspace other -
ch ws agent message --wake "pick this back up"
```

- **Messages are for the agent**, while notifications, the status bar and
  [questions](#asking-you) are for you. The agent never sees a notification, and you see a
  message only in the agent's transcript.
- A busy agent reads it at its next step, and an idle one starts a turn on it.
  The command returns once the agent has taken it: sent, not read.
- The agent is told who sent it: `CodeHydra · workspace <name>` for the
  workspace your shell is in (even when `--workspace` names another),
  `CodeHydra · ch` from outside any workspace, or
  `CodeHydra · automation <plugin>/<automation>`. The sender cannot be chosen.
- A hibernated workspace, or one whose agent terminal is closed, has no agent
  to take it, and the command fails (exit 6). `--wake` wakes the workspace or
  reopens the agent terminal, then waits up to 90 seconds for the agent to
  start — also for a workspace that is still opening or waking, whose agent
  terminal starts once its editor is up. It does not switch to the workspace.
  An agent started this way reads **busy** from its start until its turn on
  the message ends, never idle in between (so no chime until then). It reads
  idle (waiting on you) instead when the message is not sent, when the agent
  is up but does not take the message for a minute (a dialog blocks its
  start), or when it takes the message but starts no turn on it within 30
  seconds (it holds the message for your approval, below).
  An agent still starting in an open terminal is waited for (up to 30 seconds)
  even without `--wake`.
- **Claude Code** in bypass-permissions mode on macOS and Linux holds a
  message from outside until you approve it in its terminal. The dialog closes
  after five minutes and drops the message. In every other mode, and in every
  mode on Windows, the message is delivered straight away.
- **OpenCode** runs a message sent while it is busy as its own turn, once the
  current one ends. The message starts with `[from <sender>]`.

### Status and permissions

Busy and idle come from the agent itself: Claude Code through its hooks,
OpenCode through its server's events. A pending permission prompt, or a
question the agent asked you, counts as idle — the agent is waiting on you.

A workspace created with a prompt reads busy from the moment its agent starts.
Claude Code reports nothing while a question blocks its start, such as whether
you trust the folder, so if its session has not started within a minute the
workspace reads idle. Once you answer, it turns busy again and runs the prompt.

So does a [question](#asking-you) put to you — a dialog, pick list, text
prompt or file dialog in the workspace's editor, or a `ws ask --sidebar` card —
raised by the agent, `ch` or a plugin. The workspace reads idle until you
answer or dismiss it, even while the agent keeps working and even with no agent
running, then returns to its real status. A toast does not count: it waits for
nothing.

### Pages and browsers

Agents are told to show you pages inside the workspace rather than in your OS
browser:

- **What they open** — a dev server, docs, a PR page, a report they
  generated — goes to a tab of the workspace's [browser](#the-browser) with
  `ch ws browser … --foreground`, so it comes to the front. They name a tab
  they keep coming back to (`--tab devserver`) and show the next change in it.
  Login and OAuth pages are the exception: they go to your signed-in OS
  browser (`--system`). An agent opens a page unasked only when it made it for
  you to look at (a report, a dev server showing its change) and prints other
  links.
- **Claude Code cannot publish claude.ai Artifacts**: CodeHydra launches it
  with `--disallowedTools=Artifact`, so pages it builds stay on disk and open
  in a browser tab.

This is guidance, not enforcement: a tool that opens a browser by itself
(`gh … --web`, a dev server) still uses your OS browser, and so does anything
opened on purpose with `xdg-open`, `open` or `ch ws open`.

### Session titles

Both agents give a session a title of their own — Claude Code a few seconds
into its first turn, OpenCode after its first prompt — and Claude Code's
`/rename` gives it one by hand. CodeHydra keeps the title of the workspace's
current session as the workspace's `agent-title` and shows it wherever the
workspace has no title of its own: on its sidebar row, on notification cards
about it and in the window title. A title you set (`ch ws title`, a plugin, an
automation, the agent through `workspace_set_title`) always wins, and clearing
it brings the agent's back.

The agent's title follows the session: a `/rename` shows from the end of the
agent's turn, and a new session (Claude Code's `/clear` or `/resume`, a
restart) keeps showing the previous title until it has its own. Claude Code's
title is read from the session's transcript at the end of each turn; while the
session has none yet, CodeHydra keeps looking for up to 30 seconds after the
turn. CodeHydra never sends a title to the agent.

To show only titles you set, turn `agent.use-title` off (settings dialog, group
**agent**). The `agent-title` is still kept up to date, so turning it back on
shows the current one at once.

### The browser

Each workspace's editor has CodeHydra's own browser: every page is an editor
tab, so pages can be split, moved and closed like files, and any number can be
open. Pages open in it from `ch ws browser` (and the MCP tool
`workspace_open_browser`) or the command palette (**CodeHydra: Open Browser**).
VS Code's own Simple Browser is still there for extensions that use it.

- **Toolbar** — back, forward, reload, the address bar, the zoom level (shown
  when not 100%; click to reset), **DevTools** and **Open in system browser**. The address
  bar and the tab's title and icon follow the page as you click around, and
  reload reloads the page you are on. Alt+Left / Alt+Right go back and
  forward; Ctrl + / Ctrl - / Ctrl 0 zoom the page (per tab). The address bar
  takes a URL, a host (`localhost:3000` opens over http, other hosts over
  https) or an absolute path (`/…`, `~/…`).
- **DevTools** — the `<>` button splits the tab: the page and Chromium's
  DevTools for it, side by side. The button next to it, there while DevTools is
  open, moves DevTools below the page or back beside it; drag the divider to
  resize. New tabs open it on the side you last chose. Click `<>` again to close
  it. Each tab has its own, it is closed after the editor reloads, and it does
  not disconnect scripts or agents driving the tab (see CDP below) — though a
  page paused in the debugger is paused for them too. There is no device
  emulation (the viewport is the tab's size), and a hard reload from DevTools is
  a normal one: tick **Disable cache** in its Network panel instead.
- **Local files** — a `file://` URL or a path opens from disk, with the
  page's relative links, stylesheets and scripts. A folder shows its
  `index.html`, or else a listing. A file that is missing or unreadable shows a
  "site can't be reached" error. PDFs do not display — VS Code sandboxes the
  pages its tabs show, and Chromium's PDF viewer refuses to run sandboxed —
  open them with `ch ws open <path>` instead. **Open in system browser** (here
  or in Simple Browser) hands a local file to your OS, which opens it in the
  default app for its type — your browser, for an `.html` file.
- **New windows** — a link meant for a new window (`target=_blank`, a Ctrl or
  middle click) or a page's `window.open` opens a new browser tab in front. A
  popup that talks back to the page that opened it (some OAuth logins) does not
  work in a tab; send such sites to your OS browser (next item). Alerts and
  other dialogs a page raises do not show.
- **Sites for the OS browser** — the VS Code setting
  `codehydra.browser.openExternally` lists pages that always open in your OS
  browser instead: a host, optionally with a path, where `*` matches anything
  (`*.github.com`, `localhost:8080`, `github.com/login/*`). A host without a
  port matches any port. It applies to every page a tab would open — a new tab,
  a link, a redirect — and the tab stays where it was. Set it for yourself or
  per repository (`.vscode/settings.json`); empty by default.
- **Restore** — tabs come back when the workspace's editor reloads, wakes from
  hibernation or CodeHydra restarts, with their name, page and zoom. The page
  loads afresh: scroll position and form input are gone.
- **Downloads** — a download asks where to save it, starting in the folder of
  the workspace on screen.
- **Driving tabs from scripts and agents (CDP)** — a workspace's tabs speak the
  Chrome DevTools Protocol, so Playwright (`chromium.connectOverCDP(url)`) can
  drive them, and so can other clients that connect to a browser over CDP
  with flattened sessions. The URL is in every terminal of the workspace, its agent's
  included, as `CODEHYDRA_BROWSER_CDP_URL`, and `ch ws browser --cdp` prints
  it. A connection sees that workspace's tabs and nothing else: each tab is a
  page, a tab opened later (a link, `window.open`, `ch ws browser`) shows up as
  a new page, `newPage()` opens a tab in front and a page's `close()` closes its
  tab.
  - **Only a tab on screen takes input.** Clicks, typing and screenshots need
    the tab's workspace shown and the tab in front of its group, and nothing
    brings a tab forward on its own: call `page.bringToFront()`, which switches
    to the workspace and brings the tab forward. In the background, evaluating,
    navigating and events still work; a click or fill waits until it times out,
    with a warning in the page's console saying why, and a screenshot fails.
  - **A screenshot is what the tab shows**, PNG only: no full-page screenshots,
    and whatever is drawn over the tab (a menu) is in it.
  - **The viewport is the tab's size**: `setViewportSize` and device emulation
    fail.
  - **Local files**: `goto` a `file://` URL loads it the way the tab does, and
    the page's URL and its requests read `file:///…`. Only script running in
    the page sees where it really loads from: `location.href` reads
    `https://file.codehydra.invalid/…`.
  - **Request interception** (`page.route`) catches `http://` requests;
    `https://` requests (local files included) pass it by and load as usual.
  - **A tab never shown yet has no page**: one opened behind the active editor,
    or brought back by a reload of the editor, loads its page the first time
    it is in front.
  - The URL changes each time CodeHydra starts, and it is the only key: anyone
    with it can drive the tabs (it listens on `127.0.0.1` only). Connecting to
    a hibernated workspace wakes it. Opening DevTools on CodeHydra's window
    drops every connection; connect again once it is closed.

A page cannot reach the editor: it runs on its own origin, and only
CodeHydra's address bar, reload and zoom reach into it.

### What agents are told

You don't have to explain CodeHydra to your agent. Every session gets a short
system prompt: what busy and idle mean (so it ends its turn only when it needs
you) and when a background sub-agent (or, in Claude Code, a workflow) may stop holding it busy (`[bg]`: only
one it isn't waiting on, see [Background processes](#background-processes-ch-bg)), how to wait on
one later (`ch ws status set busy`, only when it needs no response from you) and how to end on a
progress update while that work runs (`--notify`), that the worktree's
lifecycle belongs to CodeHydra, that an `index.lock`
that survives a retry while no git process is running is stale and can be
deleted (otherwise it gives you the lock's path), that creating another
workspace is your call, that `ch` is on its `PATH`, that
`code <path>` opens a file in your editor, how to
[show you pages](#pages-and-browsers), how to drive a browser tab over CDP
(`$CODEHYDRA_BROWSER_CDP_URL`, see [The browser](#the-browser)), and that `ch guide` explains
CodeHydra. Claude Code is also told about `ch bg`. The MCP server adds: pass a
prompt when creating a workspace, and file a bug report only when asked.

A line in your project's `CLAUDE.md` or `AGENTS.md` is the place to tighten or
loosen any of it. With OpenCode the prompt is added to the `instructions` list,
alongside any entries in your own `opencode.json`.

## CLI and MCP

### The `ch` command

`ch` lives in the `bin` folder of the data directory. It is on the `PATH` of
every editor terminal, the agent, and plugin scripts. To use it from any other
shell, turn on **cli › install-global** in the settings (or run
`ch config set cli.install-global true`) and restart CodeHydra; ticking the box
on first start needs no restart. Turning it off removes `ch` again, also at the
next start:

| OS      | What is installed                                                                                                                                                                   |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows | A folder `cli-global` in the data directory, holding only `ch.cmd` and `ch` (for Git Bash), is added to your user `PATH` — no admin rights. Terminals started afterwards find `ch`. |
| Linux   | A small `ch` script in `~/.local/bin`. If that folder is not on your `PATH`, the notification says so and you add it in your shell's startup file.                                  |
| macOS   | A small `ch` script in `/usr/local/bin`. When that folder is not writable for you, macOS asks for an administrator password.                                                        |

Only `ch` is exposed — not the editor's `code`, which would shadow VS Code's.
A `ch` already there that CodeHydra did not install is left alone (the install
fails). When installing or removing fails — or you decline the password prompt —
a notification says why and the setting goes back to what it was; change it again
and restart to retry. While it is on, every start puts a missing or outdated
`ch` back, never with a password prompt; when that fails, a notification says so
(turn the setting off, restart, then on and restart again). Only an installed
CodeHydra installs it; a development build does nothing.

`ch` finds CodeHydra by itself. **If CodeHydra is not running, `ch` starts it**
(its window comes to the front), prints `Starting CodeHydra…` on a terminal,
and waits until it has reopened your projects, so a command run from inside a
workspace finds it — up to two minutes, then it exits 3. This needs a CodeHydra
that has run once since this version (that is when it records how to start
itself); a development build is never started this way, nor is CodeHydra
started from a CodeHydra terminal whose instance went away, or from a script
CodeHydra runs (a plugin's hook or automation, a wakeup script).

`ch running` says whether CodeHydra is running, and never starts it: it prints
`running`, `starting` (up, but still reopening projects) or `not running` —
JSON `{"running": …, "ready": …}` when piped or with `--format json` — and
exits 0 when it is running (or starting) and 3 when it is not.

`ch --help` lists the commands (it needs the running app, and starts it), and
`ch <command> --help` shows one command's arguments:

| Command                                                            | Purpose                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ws status`                                                        | The project type's `status` and `statusDescription` (git: `clean`, `dirty`, `unmerged`, `dirty-unmerged`; `isDirty` and `unmergedCommits` under `details`), agent status and wakeup (`--refresh` fetches first)                           |
| `ws processes`                                                     | The [processes](#processes) running in the workspace, as a tree with CPU, memory and ports                                                                                                                                                |
| `ws create <name> [base]`                                          | New workspace (`--project`, `--tracking`, `--prompt`, `--agent`, `--model`, `--permission-mode`, `--agent-name`)                                                                                                                          |
| `ws delete`                                                        | Delete the workspace (`--keep-branch`, `--ignore-warnings`, `--no-wait`)                                                                                                                                                                  |
| `ws hibernate`, `ws wake`                                          | Hibernate (with a [wakeup](#wakeups): `--wakeup <script>`, `--wakeup-blocking <script>`, `--timeout`, …) / wake                                                                                                                           |
| `ws wakeup set [<script>]\|clear\|show`                            | The [wakeup](#wakeups) (`--blocking`, `--shell`, `--env KEY=VALUE`, `--timeout`; `-` reads the script from stdin)                                                                                                                         |
| `ws switch <workspace>`                                            | Make a workspace the active one (`switched: false` while the New workspace form has input)                                                                                                                                                |
| `ws title [title]`                                                 | Sidebar title; with no title, clears it and the row shows the agent's session title or the branch again                                                                                                                                   |
| `ws tag ls`, `ws tag set <name>`, `ws tag rm <name>`               | Tags (`--color`, `--label`, `--description`; `set` replaces the whole tag)                                                                                                                                                                |
| `ws metadata get`, `ws metadata set <key> <value>`                 | Raw workspace metadata                                                                                                                                                                                                                    |
| `ws agent open\|close\|restart\|session`                           | The agent terminal and server                                                                                                                                                                                                             |
| `ws agent message <text>`                                          | [Message the running agent](#messages-to-a-running-agent) (`-` reads stdin, `--wake`)                                                                                                                                                     |
| `ws status set <idle\|busy>`                                       | Report the agent's status; `busy` before the turn ends keeps it busy beside `[bg]` work until the next prompt, `busy --notify` tells you first and turns busy once you have seen it ([Background processes](#background-processes-ch-bg)) |
| `ws notify`, `ws status-bar`                                       | For you: a toast or status-bar text in the editor; neither waits                                                                                                                                                                          |
| `ws ask`, `ws select`, `ws input`, `ws pick-file`                  | For you: a question that waits for your answer, see [Asking you](#asking-you)                                                                                                                                                             |
| `notification show <title>`, `notification close <id>`             | For you: a card in CodeHydra's sidebar, see below                                                                                                                                                                                         |
| `ws goto`, `ws diff`, `ws preview`, `ws browser`                   | Open a file (`file:line:col`), a diff, a markdown preview, a page in a browser tab (see below)                                                                                                                                            |
| `ws vscode-command <command>`                                      | Run a VS Code command                                                                                                                                                                                                                     |
| `ws open <path>`                                                   | Open with the OS (`--reveal` shows it in the file manager)                                                                                                                                                                                |
| `project list`, `project open <target>`, `project close <project>` | Projects (a path, a git URL or `org/repo`; `--remove-local-repo`)                                                                                                                                                                         |
| `lock take`, `lock release`, `lock ls`, `lock run`                 | Locks, see below                                                                                                                                                                                                                          |
| `config list\|get\|set\|reset`                                     | Settings, see [Configuration](#configuration)                                                                                                                                                                                             |
| `plugin list\|enable\|disable\|errors\|schema\|render`             | Plugins, see [Managing plugins](#managing-plugins)                                                                                                                                                                                        |
| `guide [section]`                                                  | This guide, or one `##` section of it                                                                                                                                                                                                     |
| `stats summary`, `stats events`                                    | Time spent by you and by agents, see [Statistics](#statistics)                                                                                                                                                                            |
| `log <level> <message>`                                            | Write to CodeHydra's log                                                                                                                                                                                                                  |
| `report-issue <description>`                                       | File a bug report                                                                                                                                                                                                                         |
| `wait-until`                                                       | Wait until workspaces are deleted, hibernated or awake (`--deleted`, `--hibernated`, `--woken`, `--all`, `--timeout`), see [Waiting for workspaces](#waiting-for-workspaces)                                                              |
| `bg <cmd…>`                                                        | Run a command without keeping the workspace busy                                                                                                                                                                                          |
| `mcp`, `claude`, `opencode`                                        | The MCP server and agent launchers CodeHydra itself uses; extra arguments go to the agent                                                                                                                                                 |

```sh
ch ws status
ch ws create feature-auth main --prompt "add login with GitHub"
ch ws title "Auth rework"
ch ws title                    # clears the title again
ch ws tag set review --color "#3498db"
ch ws delete --workspace feature-auth --keep-branch
ch guide plugins
```

- `ch` acts on the workspace containing the current directory.
  `--workspace <workspace>` targets another, on every command that acts on a
  workspace: its name, `<project>::<name>`, or its full
  [ref](#workspace-and-project-refs). A name is looked up in your own project
  first (the one the current directory's workspace belongs to, or whose
  checkout you are in) and wins there; otherwise it must be unique across the
  other open projects. `--project <project>` (a name, the checkout's path, the
  origin it was cloned from, `<type>::<identifier>` — the part of its ref after
  the machine, e.g. `git::github.com/org/my-app` — or its ref) looks the name up
  in that project only. An origin with no type in front means git. A workspace's path is not accepted. A name that matches no open
  workspace fails the command with exit 6; one that matches several fails it
  with exit 2 — add `--project` or pass the ref. `--project` without `--workspace` is exit 2 (except on
  `ws create`, `ws switch` and `stats`, whose own `--project` it is). On a command that
  acts on no workspace (`project`, `config`, `guide`, `log`, `lock ls`,
  `wait-until`, `ws create`, …) `--workspace` is exit 2 rather than ignored.
- `project`, `config`, `guide`, `log`, `stats`, `report-issue`, `lock ls`,
  `wait-until`, `notification`, `ws switch`, `ws open` and `ws create --project …` work
  outside a workspace, and so does every workspace command given `--workspace`;
  other workspace commands exit 4 there.
- `--format auto` (the default) prints human-readable output at a terminal and
  JSON when piped — errors too, as `{"error", "exitCode"}` on stderr;
  `--format json` or `--format text` forces either. `ch guide` prints markdown
  unless `--format json` is given. An unknown flag is a usage error (exit 2).
  Progress (clones, deletions) goes to stderr when it is a terminal: the
  progress of the workspace the command acts on (`ws delete --workspace other`
  shows the other workspace's teardown), and of whatever a command with no
  target starts (`ws create`, `project open`).
- Exit codes: 0 ok, 1 failed, 2 usage, 3 CodeHydra not reachable, 4 not in a
  workspace, 5 conflict, 6 not found.
- `ws browser <url|path>` opens a page in a tab of the workspace's
  [browser](#the-browser) and prints the tab's name (`{ "tab": "tab-ab34c9f1" }`).
  A host needs no scheme: `localhost:3000` (or any host with a port) opens over
  http, `example.com` over https. A path (relative to where you stand, or
  `~/…`) opens that local file or folder. A name that could be either is the
  file when it exists or ends in `.html`, else the host; `./name` is always
  the file. Without `--tab` the name comes from the URL (`tab-ab34c9f1`): opening
  the same URL again reloads that tab, going back to the URL if you clicked away
  from it, and any other URL opens a new tab. The `#fragment` does not count:
  `report.html#a` and `report.html#b` share a tab. The
  command palette's **Open Browser** does the same. `--tab <name>` names the
  tab yourself, also to get a second tab on the same URL: a tab of
  that name shows the URL (reloading it when it already shows it), and a name
  no open tab has opens a new tab under it, so you can pick the name up front.
  A tab opens or updates behind the active editor; `--foreground` brings it to
  the front without taking keyboard focus, and `--tab <name> --foreground`
  with no URL only brings that tab forward (exit 6 when no tab has the name).
  A tab that has never been in front loads its page the first time it is.
  `--system` opens the URL in your OS browser instead, and `--list` prints the
  open tabs with their URL and title. `--cdp` prints the workspace's
  [CDP endpoint](#the-browser) for its tabs (`{ "url": "http://127.0.0.1:…" }`),
  the same as `CODEHYDRA_BROWSER_CDP_URL`.

### Workspace and project refs

Every workspace and project has a ref: the one name that identifies it,
whatever else changes.

```
ch::local::git::github.com/org/my-app             (a project cloned from a URL)
ch::local::git::/home/me/src/my-app               (a project opened from a folder)
ch::local::git::/home/me/src/my-app::feature-x    (a workspace of it)
```

A project's ref names the machine (`local` for now), then the project's type
(`git`, the only one so far), then what that type names the project by: for
git, the origin it was cloned from (normalized: no scheme, lower case) or the
folder it was opened from. A workspace's ref adds its name. A ref survives
CodeHydra moving its clones and worktrees, and a workspace switching branch.
Every `--workspace` / `--project` (and MCP's `workspace` / `project`) accepts
one; `ch project list` shows them, and plugins receive them. A project cannot
be cloned from a path on this machine (or a `file:` URL): it would get the same
ref as that folder opened directly — open the folder instead.

Refs written before project types had no type (`ch::local::github.com/org/my-app`,
`ch::local::/home/me/src/my-app::feature-x`). They are still accepted wherever
a ref is, and name the git project they always did, but CodeHydra only ever
shows and hands out refs with a type — a plugin or script comparing refs as
text should compare against the new form. Remembered plugin answers, automation
entries and collapsed sidebar cards stored under an old ref carry over.

### Workspace metadata

Every workspace carries string key/value metadata: its sidebar `title`, its
tags (`tags.<name>`, each a JSON `{ color, label, description }`) and any keys
you add with `ch ws metadata set`. It lives in the worktree's own git
directory (`.git/worktrees/<id>/codehydra.json` in the repository), not in git
config, so it survives renaming the branch or detaching HEAD, moves with
`git worktree move`, and is gone when the worktree is.

Some keys are CodeHydra's own, and `ws metadata get` shows them read-only:

| Key           | Meaning                                                                 |
| ------------- | ----------------------------------------------------------------------- |
| `base`        | The branch the workspace was created from                               |
| `name`        | The workspace's name, fixed when it is created or adopted               |
| `agent`       | The agent the workspace runs (`claude` or `opencode`)                   |
| `agent-title` | The title of the agent's session, see [Session titles](#session-titles) |
| `hibernated`  | `true` while the workspace is hibernated                                |
| `source`      | The `<plugin>/<automation>` that created or last matched it             |
| `wakeup`      | The [wakeup](#wakeups), as JSON                                         |

Setting one of those — or a key CodeHydra keeps to itself and does not show —
is refused, from `ch`, MCP, the extension API, plugin actions and automation
items alike. Hibernate, wake and creation change them, and the agent's session
`agent-title`. A workspace from a
version that did not record `name` gets the name it showed until then (its
branch, else its directory) the first time its project opens.

Versions before this one kept metadata in git config
(`branch.<name>.codehydra.*`). Opening a project moves its workspaces' entries
into their files — recording the current `agent` setting for a workspace that
had no agent of its own, since that is the agent it has been running — and
removes them from git config, along with the entries of
branches that no longer exist; entries of a branch CodeHydra does not manage
stay, in case another CodeHydra (a development build, say) still uses them.
An older version opened afterwards no longer sees that metadata.

### Locks

A lock is a single-holder resource shared across workspaces — one phone, one
port, one test database. Locks are advisory: nothing stops a command that does
not ask.

```sh
ch lock take device "smoke test"    # waits its turn (FIFO), then holds it
ch lock take device --no-wait       # exit 5 at once if someone holds it
ch lock ls
ch lock release device              # or no name: everything this workspace holds
ch lock run device -- npm run e2e   # hold only while the command runs
ch lock run device,port -- npm run e2e   # several locks for one command
```

- The **workspace** holds the lock, not the process: it stays held after
  `take` returns, until `release`, or the workspace hibernates, is deleted or
  its project is closed. Closing the agent terminal does not release it.
- Taking a lock the workspace already holds succeeds at once and changes
  nothing; the answer says `acquired: false`, with how long it has been `held`
  and its `reason`.
- Every agent of a workspace shares its locks, sub-agents included, so a lock
  never keeps two sub-agents of one workspace apart: the agent that started them
  decides which one uses the resource when. A sub-agent in a worktree of its
  own is in no workspace, so a plain `ch lock take` there fails (exit 4); with
  `--workspace <parent>`, or through MCP, it takes the parent's lock.
- `--scope global` (the default) is shared by every project; `--scope project`
  only by the workspaces of this project.
- The sidebar shows the holder with a `🔒 name` tag and waiters with `⏳ name`.
- Locks live in memory and are gone after a restart.
- `ch lock run` ties the lock to its own process; without a command it holds
  until killed (run that under `ch bg`, or the workspace stays busy).
- A workspace can hold several locks. `ch lock run a,b` takes them one at a
  time in name order, and if one cannot be taken it releases the others and
  does not run the command.
- A take that would leave two workspaces waiting for each other (each
  holds a lock the other is waiting for, possibly through others in between)
  fails at once with exit 5, naming the loop, rather than waiting forever.
  Release what you hold and take the locks together with `ch lock run a,b`,
  or try again later.
- Releasing a lock the workspace does not hold exits 6.
- A waiter never takes a held lock. To break one whose holder is stuck or
  gone, release it as the holder, from any shell:
  `ch lock release device --workspace <holder>`. That ends the hold, not
  whatever the holder is still running.

### Sidebar notifications

`ch notification show` puts a card in CodeHydra's own sidebar — the same kind
CodeHydra uses for clone progress and errors, visible whichever workspace you
are looking at. (`ch ws notify` is different: a toast inside one workspace's
editor.) Both are for you, and no agent sees them. To tell an agent
something, [send it a message](#messages-to-a-running-agent). Neither waits
or has buttons: a question is [`ch ws ask`](#asking-you).

```sh
ch notification show "Nightly build finished"
id=$(ch notification show "Building" --type spinner --percent 0 | jq -r .id)
ch notification show "Building" --id "$id" --type spinner --percent 50
ch notification close "$id"
```

- It returns the card's `id` (`{"id": …}` when piped). Pass `--id` to change
  that card (progress, a new message) and `ch notification close <id>` to
  remove it. Changing a card that was dismissed exits 6.
- `--type info|warning|error|spinner` (default `info`), `--message` for a
  second line, `--percent 0..100` for a bar, `--no-dismissible` to hide the
  dismiss button.
- A card is app-wide. `--attach` ties it to the current workspace
  (`--workspace` to another): it names the workspace, clicking its title
  switches there, and it closes when the workspace is deleted.
- A card that says exactly what an open card says joins it (a counter) and
  gets its id; it goes away once every caller that raised it has closed it.

### Asking you

Four commands put a question to you and wait for the answer. A notification
tells you something and never waits; a question always does.

```sh
ch ws ask "Deploy to staging?" --options Deploy --options Skip
ch ws ask "Deploy to staging?" --options Deploy --detail "main is green" --sidebar
ch ws select "Which branch?" --options main --options '{"label":"dev","description":"nightly"}'
ch ws select "Run which suites?" --options unit --options e2e --many
ch ws input "Release name" --value v1.2.0
ch ws pick-file "Pick a screenshot" --filters '{"Images":["png","jpg"]}'
```

- **`ws ask`** — a question with 1 to 5 buttons (50 characters each). It is a
  dialog in the workspace's editor — the workspace's sidebar row shows as
  waiting for you until you answer it — or with `--sidebar` a card in that row,
  which you see from any workspace. **Cancel is always there** — the dialog's
  own Cancel button, the card's × — so never pass one as an option. `--detail`
  adds a second line, `--level info|warning|error` sets the dialog's icon (a
  card always looks like a question). Two questions are two cards.
- **`ws select`** — a list you can filter, for more options than buttons hold,
  long labels, or several answers (`--many`). An option is a label or a JSON
  object: `{"label": …, "description": …, "detail": …, "picked": true}`
  (`picked` ticks it in advance, with `--many`). `--hint` is the filter box's
  placeholder.
- **`ws input`** — free text: `--value` fills it in, `--password` masks it,
  `--hint` is the placeholder.
- **`ws pick-file`** — an open dialog for files, `--folders` for folders,
  `--many` for several, `--save` for a save dialog (a path that need not
  exist). `--filters` limits the file types, `--start` is where it opens
  (relative to your shell's directory). It browses the machine the workspace
  runs on.
- Each returns `{"answer": …}`: the clicked button, the chosen label (a list
  with `--many`), the text or the path. It is `null` if you cancelled or
  pressed <kbd>Escape</kbd>, `--timeout <seconds>` passed, or the command was
  stopped (<kbd>Ctrl</kbd>+<kbd>C</kbd>, an agent's turn cancelled). Read it
  with `jq -r .answer`.
- While a question is open, its workspace shows as waiting for you, like an
  agent that went idle. A stopped or timed-out `select`, `input` or
  `ask --sidebar` closes; an `ask` dialog or a file dialog cannot be closed
  from outside, so it stays until you dismiss it, and that answer goes nowhere.
- The dialogs, lists and file pickers appear in the workspace's editor, so you
  see them when you are on that workspace (its green row tells you one is
  waiting); a `ws ask --sidebar` card shows in the sidebar from
  anywhere. A plugin's automation cannot ask; a plugin script can run
  `ch ws ask` itself.

### MCP

The agents reach the same operations as MCP tools (`ch mcp` is the server both
agents launch):

| Area       | Tools                                                                                                                                                                                                                                                                                                                                                                            |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspaces | `workspace_get_status`, `workspace_create`, `workspace_delete`, `workspace_switch`, `workspace_hibernate`, `workspace_wake`, `workspace_set_wakeup`, `workspace_clear_wakeup`, `workspace_get_wakeup`, `workspace_list_processes`, `workspace_set_title`, `workspace_list_tags`, `workspace_set_tag`, `workspace_remove_tag`, `workspace_get_metadata`, `workspace_set_metadata` |
| Agent      | `workspace_get_agent_session`, `workspace_restart_agent_server`, `workspace_open_agent`, `workspace_close_agent`, `workspace_send_agent_message`, `workspace_set_agent_status`                                                                                                                                                                                                   |
| Editor     | `workspace_execute_command`, `ui_show_message`, `workspace_open_browser`, `workspace_open_diff`, `workspace_goto`, `workspace_preview_markdown`, `system_open_path`                                                                                                                                                                                                              |
| Questions  | `ui_ask`, `ui_select`, `ui_input`, `ui_pick_file`                                                                                                                                                                                                                                                                                                                                |
| Projects   | `project_list`, `project_open`, `project_close`                                                                                                                                                                                                                                                                                                                                  |
| Locks      | `lock_take` (does not wait unless asked), `lock_release`, `lock_list`                                                                                                                                                                                                                                                                                                            |
| Sidebar    | `notification_show`, `notification_close`                                                                                                                                                                                                                                                                                                                                        |
| Other      | `config_get`, `config_list`, `config_set`, `config_reset`, `guide`, `log`, `report_bug`, `stats_summary`, `stats_events`                                                                                                                                                                                                                                                         |

Tools that can act on another workspace take `workspace` (a name,
`<project>::<name>` or a ref, looked up like `--workspace`: the agent's own
project first) and `project`. They are the same fields as `ch`'s `--workspace` and `--project` and
the API server's `workspace` and `project`, and mean the same thing on each.

You don't need to learn any of it. Just describe what you want in plain
language:

- "Open a workspace for the login bug and tell its agent to fix it"
- "Hibernate the workspaces I'm not using"
- "Save all open files"

## Troubleshooting

### A workspace's log

Each workspace's editor has a **CodeHydra Log** output channel (View → Output,
then pick it from the list): what CodeHydra did for that workspace — creating
its worktree, starting its agent, running its plugins' hooks, hibernating and waking
it — as it happens. Lines logged while the editor was away (while the workspace
was being created, or while it was hibernated) are shown once it connects, up
to the last 1000.

It shows Info and above by default. To see more, run **Developer: Set Log
Level…** and set the **CodeHydra Log**
channel to Debug. The level applies from then on; lines already dropped do not
come back.

Each line reads `(logger) [<trace> <intent>@<module>/<hook> <origin>] message`:
which part of CodeHydra wrote it, and on behalf of which operation — the trace
id is the same in the log file, so a line can be found there with its
surroundings.

### The log file

The full record, for every workspace and for CodeHydra itself, is in the
`logs/` folder of the data directory (see
[Where settings come from](#where-settings-come-from)); how much of it is
written is the `log.level` setting (`notice` by default; `debug` for detail).
A workspace's lines carry `<project>/<workspace>` there, so
`grep 'myproject/feature-x' <logfile>` finds them. Bug reports attach this
file.
