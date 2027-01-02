import { fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { setRouter } from "@/test/next-navigation";
import { renderWithProviders } from "@/test/render";

import { TagsTable } from "./tags-table";

vi.mock("@/lib/tags/actions", () => ({ deleteTags: vi.fn() }));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
setRouter({ refresh: vi.fn(), replace: vi.fn() });

const { usage } = vi.hoisted(() => ({ usage: { feeds: 0, timelines: 0 } }));
vi.mock("./use-tag-usage", () => ({ useTagUsage: () => usage }));

const now = new Date("2027-01-02T00:00:00Z");
const row = { id: 1, name: "News", color: "red", userId: "u", createdAt: now, updatedAt: now };

function openDeleteDialog(): string {
  renderWithProviders(<TagsTable rows={[row]} page={1} pageSize={20} total={1} />);
  fireEvent.click(screen.getAllByRole("checkbox").at(-1)!);
  fireEvent.click(screen.getByRole("button", { name: "Delete" }));
  return screen.getByRole("alertdialog").textContent ?? "";
}

beforeEach(() => void Object.assign(usage, { feeds: 0, timelines: 0 }));

describe("<TagsTable> deleting tags", () => {
  it("names the timelines that are affected", () => {
    Object.assign(usage, { feeds: 2, timelines: 1 });
    const text = openDeleteDialog();
    expect(text).toContain("removed from 2 feeds");
    expect(text).toContain("This affects 1 timeline.");
  });

  it("says nothing about timelines if none is", () => {
    expect(openDeleteDialog()).not.toMatch(/timeline/i);
  });
});
