import { describe, it, expect } from "vitest";
import { PROJECT_COLOR_COUNT, type UiProjectRow } from "@shared/ui-state";
import { inactiveProjects, sampleProjects } from "../components/sidebar-fixture";
import { makeUiWorkspaceRow } from "../test-utils";
import {
  describeRow,
  describeRowCounts,
  highlightParts,
  isInactive,
  markerRows,
  matches,
  moonToggle,
  PROJECT_COLORS,
  projectColor,
  projectFolds,
  rowCounts,
  rowGlyph,
  rowGroup,
  rowHidden,
  rowOn,
  rowStatusText,
  sleepingCounts,
  splitInactive,
  type SidebarView,
} from "./sidebar-model";

const REST: SidebarView = { find: null, query: "" };
const find = (query = "", hibernatedView: "hidden" | "all" = "all"): SidebarView => ({
  find: { hibernatedView },
  query,
});

function project(id: string, change: Partial<UiProjectRow> = {}): UiProjectRow {
  const found = sampleProjects().find((candidate) => candidate.id === id);
  if (found === undefined) throw new Error(id);
  return { ...found, ...change };
}
const rowOf = (p: UiProjectRow, name: string) => {
  const found = p.workspaces.find((row) => row.name === name);
  if (found === undefined) throw new Error(name);
  return found;
};

describe("sidebar-model", () => {
  it("counts a row at most once, by the glyph it shows, and names the non-zero counts", () => {
    const counts = rowCounts(project("codehydra").workspaces);
    // e2e-flake-hunt failed to open: it counts nowhere.
    expect(counts).toEqual({
      busy: 1,
      loading: 1,
      idle: 1,
      freshIdle: 0,
      noAgent: 0,
      hibernated: 2,
      automated: 2,
    });
    expect(describeRowCounts(counts)).toBe(
      "1 working · 1 loading · 1 waiting for you · 2 hibernated · 2 automated"
    );
    expect(describeRowCounts(rowCounts([]))).toBe("");
  });

  it("groups rows into hibernated, automated and awake", () => {
    const p = project("codehydra");
    expect(rowGroup(rowOf(p, "atomic-state-writes"))).toBe("hibernated");
    expect(rowGroup(rowOf(p, "ci-watch"))).toBe("automated");
    expect(rowGroup(rowOf(p, "redesign-sidebar"))).toBe("awake");
  });

  it("picks the status glyph", () => {
    const p = project("codehydra");
    expect(rowGlyph(rowOf(p, "redesign-sidebar"))).toBe("busy");
    expect(rowGlyph(rowOf(p, "hibernation-age"))).toBe("idle");
    expect(rowGlyph(rowOf(p, "opencode-mcp-timeout"))).toBe("pending");
    expect(rowGlyph(rowOf(p, "e2e-flake-hunt"))).toBe("failed");
    expect(rowGlyph(rowOf(p, "ci-watch"))).toBe("hibernated");
  });

  it("at rest: the hibernated list, automated rows included, only when opened", () => {
    const p = project("codehydra");
    for (const name of ["atomic-state-writes", "ci-watch"]) {
      expect(rowOn(p, rowOf(p, name), REST)).toBe(true);
      expect(rowHidden(p, rowOf(p, name), REST)).toBe(true);
    }
    const open = { ...p, hibernatedView: "all" as const };
    for (const name of ["atomic-state-writes", "ci-watch"]) {
      expect(rowHidden(open, rowOf(open, name), REST)).toBe(false);
    }
  });

  it("Find expands everything and its view decides the hibernated rows", () => {
    const p = project("infra");
    expect(projectFolds(p, REST).expanded).toBe(false);
    expect(projectFolds(p, find()).expanded).toBe(true);
    const c = project("codehydra");
    expect(rowOn(c, rowOf(c, "ci-watch"), find())).toBe(true);
    expect(rowOn(c, rowOf(c, "atomic-state-writes"), find())).toBe(true);
    expect(rowOn(c, rowOf(c, "ci-watch"), find("", "hidden"))).toBe(false);
    expect(rowOn(c, rowOf(c, "atomic-state-writes"), find("", "hidden"))).toBe(false);
  });

  it("a collapsed project shows no rows", () => {
    const infra = project("infra");
    expect(projectFolds(infra, REST)).toMatchObject({ expanded: false, bodyOpen: false });
    for (const row of infra.workspaces) {
      expect(rowHidden(infra, row, REST)).toBe(true);
    }
  });

  it("matches project, title, branch and tags", () => {
    const p = project("acme-api");
    expect(matches(p, rowOf(p, "oauth-pkce"), "pkce")).toBe(true);
    expect(matches(p, rowOf(p, "oauth-pkce"), "security")).toBe(true);
    expect(matches(p, rowOf(p, "oauth-pkce"), "acme")).toBe(true);
    expect(matches(p, rowOf(p, "oauth-pkce"), "website")).toBe(false);
  });

  it("needs every word to match, in any field and any order", () => {
    const p = project("acme-api");
    expect(matches(p, rowOf(p, "oauth-pkce"), "acm pkce")).toBe(true);
    expect(matches(p, rowOf(p, "oauth-pkce"), "pkce acm")).toBe(true);
    expect(matches(p, rowOf(p, "oauth-pkce"), "acm   oauth")).toBe(true);
    expect(matches(p, rowOf(p, "oauth-pkce"), "acm website")).toBe(false);
    expect(matches(p, rowOf(p, "oauth-pkce"), "")).toBe(true);
  });

  it("the marker walks visible rows only", () => {
    const keys = markerRows(sampleProjects(), find("ci")).map((row) => row.key);
    expect(keys).toEqual(["codehydra/ci-watch", "infra/ci-cache"]);
    const awake = markerRows(sampleProjects(), find("ci", "hidden")).map((row) => row.key);
    expect(awake).toEqual(["infra/ci-cache"]);
  });

  it("words a row's status for its accessible name", () => {
    const p = project("codehydra");
    const text = (name: string) => rowStatusText(rowOf(p, name), "Hibernated");
    expect(text("redesign-sidebar")).toMatch(/^\d+ agents? busy$|^\d+ idle, \d+ busy$/);
    expect(text("hibernation-age")).toMatch(/^\d+ agents? idle$/);
    expect(text("opencode-mcp-timeout")).toBe("Creating");
    expect(text("e2e-flake-hunt")).toBe("Failed to open");
    expect(text("atomic-state-writes")).toBe("Hibernated");
    const none = { ...rowOf(p, "hibernation-age"), agent: { type: "none" as const } };
    expect(rowStatusText(none, "Hibernated")).toBe("No agents running");
  });

  it("toggles the moon between hidden and the whole list", () => {
    expect(moonToggle("hidden")).toBe("all");
    expect(moonToggle("all")).toBe("hidden");
  });

  it("has a distinct color for every index main assigns", () => {
    expect(PROJECT_COLORS).toHaveLength(PROJECT_COLOR_COUNT);
    expect(new Set(PROJECT_COLORS).size).toBe(PROJECT_COLOR_COUNT);
    expect(projectColor(0)).toBe(PROJECT_COLORS[0]);
    expect(projectColor(PROJECT_COLOR_COUNT - 1)).toBe(PROJECT_COLORS[PROJECT_COLOR_COUNT - 1]);
  });

  it("marks the first match of each word", () => {
    expect(highlightParts("Switch login to PKCE", "pkce login")).toEqual([
      { text: "Switch ", marked: false },
      { text: "login", marked: true },
      { text: " to ", marked: false },
      { text: "PKCE", marked: true },
    ]);
    expect(highlightParts("abab", "ab")).toEqual([
      { text: "ab", marked: true },
      { text: "ab", marked: false },
    ]);
  });

  it("merges marks that overlap or touch", () => {
    expect(highlightParts("abcdef", "abc bcd")).toEqual([
      { text: "abcd", marked: true },
      { text: "ef", marked: false },
    ]);
    expect(highlightParts("abcdef", "cd ab")).toEqual([
      { text: "abcd", marked: true },
      { text: "ef", marked: false },
    ]);
    expect(highlightParts("abcdef", "abc b")).toEqual([
      { text: "abc", marked: true },
      { text: "def", marked: false },
    ]);
  });

  it("marks nothing without a match", () => {
    expect(highlightParts("abc", "")).toEqual([{ text: "abc", marked: false }]);
    expect(highlightParts("abc", "x")).toEqual([{ text: "abc", marked: false }]);
  });

  describe("describeRow", () => {
    it("names title, branch and every tag with its label and description", () => {
      const row = makeUiWorkspaceRow("login", {
        title: "Switch login to PKCE",
        subtitle: "feat/oauth-pkce",
        subtitleIcon: "branch",
        tags: [{ name: "security" }, { name: "pr", label: "PR 12", description: "Checks running" }],
      });
      expect(describeRow(row)).toBe(
        "Switch login to PKCE\nBranch: feat/oauth-pkce\nTags: security, PR 12 (Checks running)"
      );
    });

    it("falls back to the name, once, and labels only a branch as one", () => {
      expect(describeRow(makeUiWorkspaceRow("login"))).toBe("login");
      expect(describeRow(makeUiWorkspaceRow("login", { title: "Log in" }))).toBe("Log in\nlogin");
      expect(describeRow(makeUiWorkspaceRow("login", { subtitle: "/srv/login" }))).toBe(
        "login\n/srv/login"
      );
    });
  });

  describe("inactive projects", () => {
    const hibernated = (key: string, change = {}) =>
      makeUiWorkspaceRow(key, { key, hibernated: true, ...change });
    const withRows = (workspaces: UiProjectRow["workspaces"]): UiProjectRow =>
      project("website", { workspaces });

    it("a project is inactive with no awake workspace", () => {
      expect(isInactive(withRows([]))).toBe(true);
      expect(isInactive(withRows([hibernated("a")]))).toBe(true);
      expect(isInactive(withRows([hibernated("a", { wakeupScript: "cron" })]))).toBe(true);
      expect(isInactive(withRows([hibernated("a", { status: "deleting" })]))).toBe(true);
    });

    it("a project is active with a workspace being created, or awake at all", () => {
      expect(isInactive(withRows([makeUiWorkspaceRow("n", { status: "creating" })]))).toBe(false);
      expect(isInactive(withRows([hibernated("a"), makeUiWorkspaceRow("b")]))).toBe(false);
      expect(isInactive(project("codehydra"))).toBe(false);
    });

    it("a project whose active workspace is hibernated stays active", () => {
      expect(isInactive(withRows([hibernated("a", { active: true })]))).toBe(false);
    });

    it("splits projects in main's order, and not at all in Find", () => {
      const projects = [...sampleProjects(), ...inactiveProjects()];
      const rest = splitInactive(projects, REST);
      expect(rest.inactive.map((p) => p.id)).toEqual(["empty-repo", "docs", "scripts"]);
      expect(rest.active.map((p) => p.id)).toEqual(["codehydra", "acme-api", "website", "infra"]);
      const finding = splitInactive(projects, find("doc"));
      expect(finding.inactive).toEqual([]);
      expect(finding.active).toBe(projects);
    });

    it("keeps only the sleeping counts", () => {
      expect(sleepingCounts(rowCounts(project("codehydra").workspaces))).toEqual({
        busy: 0,
        loading: 0,
        idle: 0,
        freshIdle: 0,
        noAgent: 0,
        hibernated: 2,
        automated: 2,
      });
    });
  });
});
