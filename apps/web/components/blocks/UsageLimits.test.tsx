import { render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { limitStatus, type ToolLimitStatus, type WindowStatus } from "@clausage/core";
import { UsageLimits } from "./UsageLimits";

vi.mock("./AutostartSwitch", () => ({ AutostartSwitch: () => null }));

const now = Date.UTC(2026, 10, 16, 2);
const end = Date.UTC(2026, 10, 20, 8);
const win = (over: Partial<WindowStatus>): WindowStatus => ({
  kind: "weekly", startMs: end - 7 * 86_400_000, endMs: end, rolling: false, tokens: 1000, costUSD: 1, requests: 1, usedPercent: 42, source: "reported", reportedAt: now, ...over,
});

test("shows the Fable limit and its share of the weekly limit on the weekly meter", () => {
  const status: ToolLimitStatus = {
    tool: "claude-code", fiveHour: null, hits: [], resetEvents: [],
    weekly: win({}),
    extra: [win({ label: "Weekly · Fable", usedPercent: 40, shareOfWeekly: { usedPercent: 20, allowancePercent: 50 } })],
  };
  const { container } = render(<UsageLimits tools={[status]} now={now} timeZone="UTC" />);
  const weekly = screen.getByRole("meter", { name: "Weekly limit used" });
  expect(weekly.getAttribute("aria-valuetext")).toContain("Fable 20% of 50% allowed");
  expect((weekly.querySelector(".limit-share") as HTMLElement).style.width).toBe("20%");
  expect((weekly.querySelector(".limit-cap") as HTMLElement).style.insetInlineStart).toBe("50%");
  expect(screen.getByRole("meter", { name: "Weekly · Fable limit used" }).getAttribute("aria-valuenow")).toBe("40");
  expect(container.textContent).toContain("20% of 50% of weekly");
  expect(container.textContent).not.toContain("No limit hits");
});

test("a plain model window without a share draws no segment", () => {
  const status: ToolLimitStatus = { tool: "claude-code", fiveHour: null, hits: [], resetEvents: [], weekly: win({}), extra: [win({ label: "Weekly · Opus", usedPercent: 12 })] };
  const { container } = render(<UsageLimits tools={[status]} now={now} timeZone="UTC" />);
  expect(container.querySelector(".limit-share")).toBeNull();
});

test("shows a Pro weekly-only primary limit as Weekly with no five-hour meter", () => {
  const tools = limitStatus({ events: [], now, limits: [{
    tool: "codex", planType: "prolite", timestamp: now,
    primary: { usedPercent: 42, windowMinutes: 10080, resetsAt: end },
  }] });
  render(<UsageLimits tools={tools} now={now} timeZone="UTC" />);
  expect(screen.getByRole("meter", { name: "Weekly limit used" }).getAttribute("aria-valuenow")).toBe("42");
  expect(screen.queryByText("5-hour window")).toBeNull();
  expect(screen.queryByText("Last 7 days")).toBeNull();
});
