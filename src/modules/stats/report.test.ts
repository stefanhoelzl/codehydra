/**
 * Focused tests for the statistics' day ranges and aggregation.
 * Times are built from local dates, so they hold in every time zone.
 */

import { describe, expect, it } from "vitest";
import { makeProjectRef, makeWorkspaceRef } from "../../utils/ref";
import {
  addDays,
  clampRange,
  countDays,
  dayOf,
  isDay,
  localIso,
  presetRange,
  startOf,
} from "./days";
import { barUnit, blockHours, buildReport } from "./report";
import type { StatsEvent, StatsEventType, StatsWorkspace } from "./store";

const HOUR = 3_600_000;
const MINUTE = 60_000;

/** `at("2026-12-27", 9, 30)` — a local time. */
const at = (day: string, hour = 0, minute = 0): number => startOf(day, hour) + minute * MINUTE;

function workspace(
  project: string,
  name: string,
  times: Partial<Pick<StatsWorkspace, "createdAt" | "firstSeenAt" | "deletedAt">> = {}
): StatsWorkspace {
  const projectRef = makeProjectRef("git", `/p/${project}`);
  return {
    instance: `${project}/${name}`,
    ref: makeWorkspaceRef(projectRef, name),
    name,
    projectRef,
    projectName: project,
    createdAt: null,
    firstSeenAt: at("2026-01-01"),
    deletedAt: null,
    ...times,
  };
}

const event = (
  time: number,
  type: StatsEventType,
  instance: string,
  agents: number | null = null
): StatsEvent => ({ time, type, instance, estimated: false, agents });

const NOW = at("2026-12-27", 20);
const one = workspace("app", "one");
const two = workspace("app", "two");
const site = workspace("site", "three");

describe("days", () => {
  it("steps over month ends and counts both ends of a range", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    // Spans both clock changes of the zones that have them.
    expect(countDays("2026-01-01", "2026-12-31")).toBe(365);
    expect(dayOf(at("2026-12-27", 23, 59))).toBe("2026-12-27");
  });

  it("knows which days exist", () => {
    expect(isDay("2026-02-28")).toBe(true);
    expect(isDay("2026-02-30")).toBe(false);
    expect(isDay("yesterday")).toBe(false);
  });

  it("resolves the presets, today included", () => {
    const today = "2026-12-27";
    expect(presetRange("today", today, null)).toEqual({ from: today, to: today });
    expect(presetRange("7d", today, null)).toEqual({ from: "2026-12-21", to: today });
    expect(presetRange("all", today, "2026-03-04")).toEqual({ from: "2026-03-04", to: today });
    expect(presetRange("all", today, null)).toEqual({ from: today, to: today });
  });

  it("cuts a custom range to where anything can be recorded", () => {
    const wide = { from: "0002-01-01", to: "9999-12-31" };
    expect(clampRange(wide, "2026-12-27", "2026-12-01")).toEqual({
      from: "2026-12-01",
      to: "2026-12-27",
    });
    const before = { from: "2026-01-01", to: "2026-01-02" };
    expect(clampRange(before, "2026-12-27", "2026-12-01")).toEqual({
      from: "2026-01-02",
      to: "2026-01-02",
    });
  });

  it("writes local time with its offset", () => {
    const time = at("2026-12-27", 9, 2);
    expect(localIso(time)).toMatch(/^2026-12-27T09:02:00[+-]\d{2}:\d{2}$/);
    expect(new Date(localIso(time)).getTime()).toBe(time);
  });
});

describe("buildReport", () => {
  const day = { from: "2026-12-27", to: "2026-12-27" };

  it("sums agent time over workspaces, and counts overlap once for agent busy", () => {
    const report = buildReport(
      {
        workspaces: [one, two],
        events: [
          event(at("2026-12-27", 9), "agent.busy", one.instance),
          event(at("2026-12-27", 9, 30), "agent.busy", two.instance),
          event(at("2026-12-27", 10), "agent.idle", one.instance),
          event(at("2026-12-27", 11), "agent.idle", two.instance),
          event(at("2026-12-27", 9), "user.active", one.instance),
          event(at("2026-12-27", 9, 20), "user.inactive", one.instance),
        ],
      },
      day,
      NOW
    );

    expect(report.totals).toEqual({
      active: 20 * MINUTE,
      agent: 2.5 * HOUR,
      busy: 2 * HOUR,
      shell: 0,
    });
    expect(report.activity.unit).toBe("hour");
    expect(report.activity.buckets).toHaveLength(48);
    expect(report.activity.buckets[18]).toEqual({
      from: "2026-12-27",
      to: "2026-12-27",
      hour: 9,
      active: 20 * MINUTE,
      agent: 0.5 * HOUR,
      busy: 0.5 * HOUR,
      shell: 0,
    });
    expect(report.bars.unit).toBe("day");
    expect(report.bars.buckets).toHaveLength(1);
  });

  it("counts agent time once per agent, over midnight and in every bucket", () => {
    const report = buildReport(
      {
        workspaces: [one],
        events: [
          event(at("2026-12-25", 22), "agent.busy", one.instance, 3),
          event(at("2026-12-26", 1), "agent.busy", one.instance, 20),
          event(at("2026-12-26", 2), "agent.idle", one.instance),
        ],
      },
      { from: "2026-12-26", to: "2026-12-26" },
      NOW
    );
    expect(report.totals).toEqual({ active: 0, agent: 23 * HOUR, busy: 2 * HOUR, shell: 0 });
    expect(report.projects[0]).toMatchObject({ agent: 23 * HOUR, busy: 2 * HOUR });
    expect(report.activity.buckets.slice(0, 5).map(({ agent, busy }) => [agent, busy])).toEqual([
      [1.5 * HOUR, HOUR / 2],
      [1.5 * HOUR, HOUR / 2],
      [10 * HOUR, HOUR / 2],
      [10 * HOUR, HOUR / 2],
      [0, 0],
    ]);
  });

  it("counts shells alone as busy, not as agent time, and per workspace", () => {
    const report = buildReport(
      {
        workspaces: [one, two],
        events: [
          event(at("2026-12-27", 9), "agent.busy", one.instance, 1),
          event(at("2026-12-27", 10), "agent.busy", one.instance, 0),
          event(at("2026-12-27", 12), "agent.busy", one.instance, 2),
          event(at("2026-12-27", 13), "agent.idle", one.instance),
          event(at("2026-12-27", 11), "agent.busy", two.instance, 0),
          event(at("2026-12-27", 12), "agent.idle", two.instance),
        ],
      },
      day,
      NOW
    );
    const totals = { active: 0, agent: 3 * HOUR, busy: 4 * HOUR, shell: 3 * HOUR };
    expect(report.totals).toEqual(totals);
    expect(report.projects[0]).toMatchObject(totals);
    expect(report.projects[0]!.workspaces.map((ws) => ws.shell)).toEqual([2 * HOUR, HOUR]);
    expect(
      report.activity.buckets
        .filter((_, i) => i % 2 === 0)
        .slice(9, 13)
        .map((bucket) => bucket.shell)
    ).toEqual([0, HOUR / 2, HOUR, 0]);
  });

  it("splits a period at midnight and cuts it to the range", () => {
    const events = [
      event(at("2026-12-25", 23), "agent.busy", one.instance),
      event(at("2026-12-26", 2), "agent.idle", one.instance),
    ];
    const both = buildReport(
      { workspaces: [one], events },
      { from: "2026-12-25", to: "2026-12-26" },
      NOW
    );
    expect(both.bars.buckets.map((bucket) => bucket.agent)).toEqual([HOUR, 2 * HOUR]);

    const second = buildReport(
      { workspaces: [one], events },
      { from: "2026-12-26", to: "2026-12-26" },
      NOW
    );
    expect(second.totals.agent).toBe(2 * HOUR);
  });

  it("lets a period that has not ended last until now", () => {
    const report = buildReport(
      {
        workspaces: [one],
        events: [event(at("2026-12-27", 19), "agent.busy", one.instance)],
      },
      day,
      NOW
    );
    expect(report.totals.agent).toBe(HOUR);
  });

  it("buckets add up to the totals in every unit", () => {
    const events = Array.from({ length: 40 }, (_, i) => {
      const start = at(addDays("2026-10-01", i * 2), 22, 17);
      return [
        event(start, "agent.busy", one.instance),
        event(start + 5 * HOUR, "agent.idle", one.instance),
      ];
    }).flat();
    const range = { from: "2026-10-01", to: "2026-12-27" };
    for (const activity of ["hour", "day", "week"] as const) {
      const report = buildReport({ workspaces: [one], events }, range, NOW, { activity });
      const sum = report.activity.buckets.reduce((total, bucket) => total + bucket.agent, 0);
      expect(sum).toBe(report.totals.agent);
      expect(sum).toBe(200 * HOUR);
    }
  });

  it("covers more time per square the longer the range, to keep them small", () => {
    const to = "2026-12-27"; // A Sunday.
    const hours = (days: number) => blockHours({ from: addDays(to, 1 - days), to });
    expect([1, 7, 8, 14, 30, 90, 180, 365, 1000].map(hours)).toEqual([
      0.5, 0.5, 1, 1, 2, 6, 12, 24, 24,
    ]);
    // Seven days are seven rows, also when they touch two weeks.
    expect(blockHours({ from: "2026-12-24", to: "2026-12-30" })).toBe(0.5);

    const range = { from: addDays(to, -29), to };
    const report = buildReport({ workspaces: [], events: [] }, range, NOW);
    expect(report.activity.buckets).toHaveLength(30 * 12);
    expect(report.activity.buckets[1]).toMatchObject({ from: range.from, hour: 2 });
  });

  it("switches units with the length of the range", () => {
    const units = (from: string) => {
      const report = buildReport({ workspaces: [], events: [] }, { from, to: "2026-12-27" }, NOW);
      return [report.days, report.activity.unit, report.bars.unit];
    };
    expect(units("2026-12-21")).toEqual([7, "hour", "day"]);
    expect(units("2026-10-29")).toEqual([60, "hour", "day"]);
    expect(units("2026-10-28")).toEqual([61, "hour", "week"]);
    expect(units("2025-12-28")).toEqual([365, "day", "week"]);
    expect(barUnit(61)).toBe("week");
  });

  it("lists projects and their workspaces by the user's time, deleted ones too", () => {
    const gone = workspace("app", "gone", { deletedAt: at("2026-12-27", 12) });
    const active = (ws: StatsWorkspace, hour: number, minutes: number): StatsEvent[] => [
      event(at("2026-12-27", hour), "user.active", ws.instance),
      event(at("2026-12-27", hour, minutes), "user.inactive", ws.instance),
    ];
    const report = buildReport(
      {
        workspaces: [one, gone, site, workspace("quiet", "none")],
        events: [...active(one, 8, 10), ...active(gone, 9, 20), ...active(site, 10, 50)],
      },
      day,
      NOW
    );
    expect(
      report.projects.map((project) => [
        project.name,
        project.active / MINUTE,
        project.workspaces.map((ws) => [ws.name, ws.active / MINUTE, ws.deleted]),
      ])
    ).toEqual([
      ["site", 50, [["three", 50, false]]],
      [
        "app",
        30,
        [
          ["gone", 20, true],
          ["one", 10, false],
        ],
      ],
    ]);
  });

  it("groups more than 10 workspaces by when they were created, as deep as needed", () => {
    const start = at("2026-12-27", 9);
    const created = (date: string, count: number): StatsWorkspace[] =>
      Array.from({ length: count }, (_, i) =>
        workspace("app", `${date}/${i}`, { firstSeenAt: at(date, 12) })
      );
    // They all work at the same time, for an hour.
    const projectOf = (workspaces: readonly StatsWorkspace[], groupWorkspaces = true) => {
      const events = [
        ...workspaces.map((ws) => event(start, "agent.busy", ws.instance)),
        ...workspaces.map((ws) => event(start + HOUR, "agent.idle", ws.instance)),
      ];
      return buildReport({ workspaces, events }, day, NOW, { groupWorkspaces }).projects[0]!;
    };

    const ten = projectOf(created("2026-12-01", 10));
    expect(ten.groups).toEqual([]);
    expect(ten.workspaces).toHaveLength(10);

    const many = [
      ...created("2025-03-01", 10),
      ...created("2026-11-05", 1),
      ...created("2026-12-01", 11),
      ...created("2026-12-02", 1),
    ];
    const { groups, workspaces } = projectOf(many);
    expect(workspaces).toEqual([]);
    expect(groups.map((group) => group.period)).toEqual(["2026", "2025"]);
    // Side by side, so busy is not the sum.
    expect(groups[0]).toMatchObject({ agent: 13 * HOUR, busy: HOUR, workspaces: [] });
    expect(groups[1]!.groups).toEqual([]);
    expect(groups[1]!.workspaces).toHaveLength(10);
    const [december, november] = groups[0]!.groups;
    expect(november).toMatchObject({ period: "2026-11", groups: [] });
    expect(november!.workspaces).toHaveLength(1);
    expect(december!.groups.map((group) => [group.period, group.workspaces.length])).toEqual([
      ["2026-12-02", 1],
      // A day is not split any further.
      ["2026-12-01", 11],
    ]);

    // `ch stats summary` lists them all.
    expect(projectOf(many, false)).toMatchObject({ groups: [], workspaces: { length: 23 } });
  });

  it("ignores events of workspaces that are filtered out", () => {
    const report = buildReport(
      {
        workspaces: [one],
        events: [event(at("2026-12-27", 9), "agent.busy", site.instance)],
      },
      day,
      NOW
    );
    expect(report.totals.agent).toBe(0);
  });

  it("reports the lifecycle: counts, median lifetime, share hibernated, weeks", () => {
    const range = { from: "2026-12-14", to: "2026-12-27" };
    const born = at("2026-12-14");
    const lived = (name: string, days: number) =>
      workspace("app", name, {
        createdAt: born,
        firstSeenAt: born,
        deletedAt: at(addDays("2026-12-14", days)),
      });
    const workspaces = [lived("a", 2), lived("b", 4), lived("c", 10)];
    const report = buildReport(
      {
        workspaces,
        events: [
          event(at("2026-12-16"), "workspace.hibernated", "app/b"),
          event(at("2026-12-18"), "workspace.deleted", "app/b"),
          event(at("2026-12-20"), "workspace.hibernated", "app/c"),
          event(at("2026-12-22"), "workspace.woken", "app/c"),
        ],
      },
      range,
      NOW
    );
    expect(report.lifecycle).toEqual({
      created: 3,
      deleted: 3,
      typicalLifetime: 4 * 24 * HOUR,
      // 2 + 2 of 2 + 4 + 10 days
      hibernated: 0.25,
      weeks: [
        { from: "2026-12-14", to: "2026-12-20", created: 3, deleted: 2 },
        { from: "2026-12-21", to: "2026-12-27", created: 0, deleted: 1 },
      ],
    });
  });

  it("has no lifetime or hibernated share without workspaces", () => {
    const { lifecycle } = buildReport({ workspaces: [], events: [] }, day, NOW);
    expect(lifecycle).toMatchObject({ typicalLifetime: null, hibernated: null });
  });
});
