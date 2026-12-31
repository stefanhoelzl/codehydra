/**
 * Tests for the statistics section: what the report shows, what its controls
 * ask for, and what stays in the renderer (the squares' metric, unfolding).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/svelte";
import type {
  StatsBucket,
  StatsReport,
  StatsWorkspaceGroup,
  StatsWorkspaceSet,
} from "@shared/stats-types";
import type { StatsSectionConfig } from "../types";
import StatsSection from "./StatsSection.svelte";
import { formatLifetime, formatTotal, hourTicks, levelOf } from "./format";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const day = (index: number): string => `2026-12-${String(index + 1).padStart(2, "0")}`;

function report(overrides: Partial<StatsReport> = {}): StatsReport {
  const buckets: StatsBucket[] = Array.from({ length: 14 }, (_, index) => ({
    from: day(index),
    to: day(index),
    active: index * 10 * MINUTE,
    agent: index * HOUR,
    busy: 0,
    shell: index * MINUTE,
  }));
  return {
    from: day(0),
    to: day(13),
    days: 14,
    totals: {
      active: 14 * HOUR,
      agent: 91 * HOUR,
      busy: 5 * HOUR + 5 * MINUTE,
      shell: 2 * HOUR,
    },
    activity: { unit: "day", buckets },
    bars: { unit: "day", buckets },
    projects: [
      {
        ref: "ch::local::git::/p/app",
        name: "app",
        active: 2 * HOUR,
        agent: 3 * HOUR,
        busy: HOUR,
        shell: 0,
        groups: [],
        workspaces: [
          {
            instance: "1",
            name: "title-sync",
            deleted: true,
            active: HOUR,
            agent: 22 * MINUTE,
            busy: MINUTE,
            shell: 3 * MINUTE,
          },
        ],
      },
      {
        ref: "ch::local::git::/p/site",
        name: "site",
        active: 0,
        agent: HOUR,
        busy: HOUR,
        shell: 0,
        groups: [],
        workspaces: [],
      },
    ],
    lifecycle: {
      created: 7,
      deleted: 3,
      typicalLifetime: 4 * 24 * HOUR,
      hibernated: 0.314,
      weeks: [
        { from: day(0), to: day(6), created: 5, deleted: 0 },
        { from: day(7), to: day(13), created: 2, deleted: 3 },
      ],
    },
    ...overrides,
  };
}

function setup(overrides: Partial<StatsSectionConfig> = {}) {
  const section: StatsSectionConfig = {
    type: "stats",
    id: "stats",
    closeId: "close",
    query: { range: "30d", from: day(0), to: day(13), project: "" },
    projects: [{ ref: "ch::local::git::/p/app", name: "app" }],
    earliest: "2026-11-01",
    today: day(27),
    report: report(),
    ...overrides,
  };
  const onQuery = vi.fn();
  const onClose = vi.fn();
  const { container, rerender } = render(StatsSection, { props: { section, onQuery, onClose } });
  const tips = (): string[] =>
    [...container.querySelectorAll(".square[data-tip]")].map((el) => el.getAttribute("data-tip")!);
  return { container, onQuery, onClose, tips, section, rerender };
}

describe("StatsSection", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("shows the totals and the lifecycle", () => {
    const { container } = setup();
    const values = [...container.querySelectorAll(".tile .value")].map((el) => el.textContent);
    expect(values).toEqual(["14h", "91h", "5h 05m", "2h 00m", "7", "3", "4 days", "31%"]);
    expect(screen.getByText("1h 00m per day")).toBeInTheDocument();
  });

  it("draws a square per day, for the metric picked", async () => {
    const { tips, onQuery } = setup();
    expect(tips()).toHaveLength(14);
    expect(tips()[0]).toBe("No activity\nTue 1 Dec");
    expect(tips()[13]).toBe("2h 10m\nMon 14 Dec");

    await fireEvent.click(screen.getByRole("button", { name: "Agent time" }));
    expect(tips()[13]).toBe("13h 00m\nMon 14 Dec");
    await fireEvent.click(screen.getByRole("button", { name: "Shell only" }));
    expect(tips()[13]).toBe("13m\nMon 14 Dec");
    expect(onQuery).not.toHaveBeenCalled();
  });

  // Squares per day as the backend sends them; nothing is laid out here, so the
  // width is the default one. More than a year of days does not fit.
  it.each([
    { days: 1, perDay: 48, fits: true, tip: "Thu 1 Jan, 00:30 to 01:00" },
    { days: 30, perDay: 12, fits: true, tip: "Thu 1 Jan, 02:00 to 04:00" },
    { days: 90, perDay: 4, fits: true, tip: "Thu 1 Jan, 06:00 to 12:00" },
    { days: 365, perDay: 1, fits: true, tip: "Fri 2 Jan" },
    { days: 525, perDay: 1, fits: false, tip: "Fri 2 Jan" },
  ])("fills the width with small squares for $days days", ({ days, perDay, fits, tip }) => {
    const buckets = Array.from({ length: days * perDay }, (_, index) => {
      const time = Date.UTC(2026, 0, 1 + Math.floor(index / perDay));
      const from = new Date(time).toISOString().slice(0, 10);
      const hour = ((index % perDay) * 24) / perDay;
      const times = { active: 0, agent: 0, busy: 0, shell: 0 };
      return { from, to: from, ...(perDay > 1 && { hour }), ...times };
    });
    const unit = perDay > 1 ? "hour" : "day";
    const { container, tips } = setup({ report: report({ activity: { unit, buckets } }) });
    const squares = [...container.querySelectorAll(".scroller .square")].map((el) => ({
      x: Number(el.getAttribute("x")),
      y: Number(el.getAttribute("y")),
      width: Number(el.getAttribute("width")),
    }));
    const end = Math.max(...squares.map(({ x, width }) => x + width));
    expect(container.querySelector(".scroller svg")!.getAttribute("width")).toBe(String(end));
    if (fits) expect(end).toBe(840);
    else expect(end).toBeGreaterThan(840);
    expect(Math.max(...squares.map(({ width }) => width))).toBeLessThanOrEqual(22);
    expect(new Set(squares.map(({ x, y }) => `${x} ${y}`)).size).toBe(squares.length);
    expect(tips()[1]).toBe(`No activity\n${tip}`);
  });

  it("draws a bar per time and day", () => {
    const { container } = setup();
    const bars = container.querySelectorAll("svg[aria-label^='Your time'] path");
    expect(bars).toHaveLength(14 * 4);
    const keys = [...container.querySelectorAll(".key")].map((el) => el.textContent);
    expect(keys.slice(0, 4)).toEqual(["You", "Agents", "Busy", "Shell"]);
  });

  it("draws a square per hour for a short range", () => {
    const buckets = Array.from({ length: 24 }, (_, hour) => ({
      from: day(0),
      to: day(0),
      hour,
      active: hour === 9 ? 30 * MINUTE : 0,
      agent: 0,
      busy: 0,
      shell: 0,
    }));
    const { tips } = setup({
      report: report({ days: 1, activity: { unit: "hour", buckets } }),
    });
    expect(tips()).toHaveLength(24);
    expect(tips()[9]).toBe("30m\nTue 1 Dec, 09:00 to 10:00");
    // Under two weeks the lifecycle has no chart, and a day no average.
    expect(screen.queryByRole("img", { name: /created and deleted/ })).toBeNull();
    expect(screen.queryByText(/per day$/, { selector: ".note" })).toBeNull();
  });

  it("unfolds a project to its workspaces", async () => {
    setup();
    expect(screen.queryByText("title-sync")).toBeNull();
    await fireEvent.click(screen.getByRole("button", { name: "app" }));
    const row = screen.getByText("title-sync").closest("tr")!;
    // Its agents may work side by side, so busy is a figure of its own.
    expect([...row.cells].slice(1).map((cell) => cell.textContent)).toEqual([
      "1h 00m",
      "22m",
      "1m",
      "3m",
    ]);
    expect(screen.getByText("deleted")).toBeInTheDocument();
    await fireEvent.click(screen.getByRole("button", { name: "app" }));
    expect(screen.queryByText("title-sync")).toBeNull();
  });

  it("unfolds a project with many workspaces by when they were created", async () => {
    const times = { active: HOUR, agent: HOUR, busy: HOUR, shell: 0 };
    const row = (name: string) => ({ instance: name, name, deleted: false, ...times });
    const group = (period: string, content: Partial<StatsWorkspaceSet>): StatsWorkspaceGroup => ({
      period,
      ...times,
      groups: [],
      workspaces: [],
      ...content,
    });
    const years = [
      group("2026", {
        groups: [
          group("2026-12", {
            groups: [
              group("2026-12-30", { workspaces: [row("today")] }),
              group("2026-12-29", { workspaces: [row("yesterday")] }),
            ],
          }),
        ],
      }),
      group("2025", { workspaces: [row("old")] }),
    ];
    const project = { ref: "p", name: "big", ...times, groups: years, workspaces: [] };
    setup({ report: report({ projects: [project] }) });
    const rows = (): (string | undefined)[] =>
      [...document.querySelectorAll("tbody tr")].map((tr) =>
        tr.querySelector("td")?.textContent?.trim()
      );
    expect(rows()).toEqual(["big", "2026", "2025"]);

    // The only month of its year is open right away.
    await fireEvent.click(screen.getByRole("button", { name: "2026" }));
    expect(rows()).toEqual(["big", "2026", "December", "Wed 30 Dec", "Tue 29 Dec", "2025"]);
    await fireEvent.click(screen.getByRole("button", { name: "Tue 29 Dec" }));
    expect(rows()).toContain("yesterday");
    expect(rows()).not.toContain("today");
  });

  it("does not draw the same report again when the state is pushed", async () => {
    const { rerender, section, tips } = setup();
    const laidOut = vi.spyOn(Date.prototype, "getUTCDay");
    try {
      await rerender({ section: structuredClone(section) });
      expect(laidOut).not.toHaveBeenCalled();
      await rerender({ section: { ...section, report: report({ days: 400 }) } });
      expect(laidOut).toHaveBeenCalled();
      expect(tips()[0]).toBe("No activity\nTue 1 Dec 2026");
    } finally {
      laidOut.mockRestore();
    }
  });

  it("says so when nothing was recorded", () => {
    setup({ report: report({ projects: [] }) });
    expect(screen.getByText("Nothing recorded in this time range.")).toBeInTheDocument();
  });

  it("asks for another time range, keeping the project", async () => {
    const { onQuery, section } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "90 days" }));
    expect(onQuery).toHaveBeenCalledWith({ ...section.query, range: "90d" });
    expect(document.querySelector("input[type=date]")).toBeNull();
  });

  it("asks for a project", async () => {
    const { container, onQuery, section } = setup();
    const select = container.querySelector("vscode-single-select") as HTMLElement & {
      value: string;
    };
    // The control's own change event does not bubble.
    Object.defineProperty(select, "value", { value: "ch::local::git::/p/app" });
    await fireEvent(select, new Event("change"));
    expect(onQuery).toHaveBeenCalledWith({ ...section.query, project: "ch::local::git::/p/app" });
  });

  it("closes on Escape in the project picker, unless its list is open", async () => {
    const { container, onClose } = setup();
    const select = container.querySelector("vscode-single-select") as HTMLElement & {
      open: boolean;
    };
    select.open = true;
    await fireEvent.keyDown(select, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    select.open = false;
    await fireEvent.keyDown(select, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("takes the other end along when a date is picked past it", async () => {
    const query = { range: "custom", from: day(4), to: day(9), project: "" } as const;
    const { onQuery } = setup({ query });
    const from = screen.getByLabelText("From");
    await fireEvent.change(from, { target: { value: day(11) } });
    expect(onQuery).toHaveBeenLastCalledWith({ ...query, from: day(11), to: day(11) });

    await fireEvent.change(screen.getByLabelText("to"), { target: { value: day(6) } });
    expect(onQuery).toHaveBeenLastCalledWith({ ...query, to: day(6) });

    // A year still being typed.
    onQuery.mockClear();
    await fireEvent.change(from, { target: { value: "0002-12-01" } });
    expect(onQuery).not.toHaveBeenCalled();
  });

  it("closes with its button", async () => {
    const { onClose } = setup();
    await fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows a mark's exact values under the pointer", async () => {
    const { container } = setup();
    await fireEvent.mouseMove(container.querySelector(".hit")!);
    expect(screen.getByRole("tooltip")).toHaveTextContent(
      "Tue 1 DecYou 0mAgents 0mBusy 0mShell 0m"
    );
    await fireEvent.mouseLeave(container.querySelector(".body")!);
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});

describe("format", () => {
  it("shortens long totals and lifetimes", () => {
    expect(formatTotal(9 * HOUR + 5 * MINUTE)).toBe("9h 05m");
    expect(formatTotal(1234 * HOUR)).toBe("1,234h");
    expect(formatLifetime(5 * HOUR)).toBe("5h 00m");
    expect(formatLifetime(25 * HOUR)).toBe("1 day");
  });

  it("scales shades and gridlines to the data", () => {
    expect([0, 1, 26, 51, 100].map((value) => levelOf(value * MINUTE, 100 * MINUTE))).toEqual([
      0, 1, 2, 3, 4,
    ]);
    expect(hourTicks(0)).toEqual([0, 0.5, 1]);
    expect(hourTicks(7 * HOUR)).toEqual([0, 2, 4, 6, 8]);
  });
});
