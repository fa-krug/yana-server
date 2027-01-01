import { act, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

/** A request-time no-op, which throws outside a request. See `/tags/new`'s page test. */
vi.mock("next/server", () => ({ connection: () => Promise.resolve(undefined) }));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/lib/timelines/actions", () => ({}));
vi.mock("@/lib/tags/queries", () => ({ listTagChoices: vi.fn(async () => []) }));
const { getTimeline } = vi.hoisted(() => ({ getTimeline: vi.fn() }));
vi.mock("@/lib/timelines/queries", () => ({ getTimeline }));

import EditTimelinePage from "./page";

const pageFor = (id: string) => EditTimelinePage({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  getTimeline.mockResolvedValue(null);
});

describe("/timelines/[id] page", () => {
  it("returns its element tree synchronously", () => {
    expect(pageFor("7")).not.toBeInstanceOf(Promise);
  });

  it("renders the timeline with that id", async () => {
    getTimeline.mockResolvedValue({ id: 7, name: "Keep up", tagIds: [] });
    await act(async () => {
      renderWithProviders(pageFor("7"));
    });

    expect(getTimeline).toHaveBeenCalledWith(7);
    expect(screen.getByDisplayValue("Keep up")).toBeTruthy();
  });

  it.each(["999999", "not-a-number"])("renders the not-found state for %s", async (id) => {
    await act(async () => {
      renderWithProviders(pageFor(id));
    });

    expect(screen.getByText("Not found")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Delete timeline" })).toBeNull();
  });
});
