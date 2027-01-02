import { act, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

/** A request-time no-op, which throws outside a request. See `/tags/new`'s page test. */
vi.mock("next/server", () => ({ connection: () => Promise.resolve(undefined) }));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/lib/timelines/actions", () => ({}));
vi.mock("@/lib/tags/queries", () => ({ listTagChoices: vi.fn(async () => []) }));
vi.mock("@/lib/timelines/queries", () => ({ listTimelines: vi.fn(async () => []) }));

import TimelinesPage from "./page";

describe("/timelines page", () => {
  it("returns its element tree synchronously", () => {
    expect(TimelinesPage()).not.toBeInstanceOf(Promise);
  });

  it("offers a new timeline, and points to tags when the user has neither", async () => {
    let container!: HTMLElement;
    await act(async () => {
      ({ container } = renderWithProviders(TimelinesPage()));
    });

    // The breadcrumb already names the page.
    expect(container.querySelector("h1")).toBeNull();
    expect(screen.getByRole("link", { name: "New timeline" }).getAttribute("href")).toBe(
      "/timelines/new",
    );
    expect(screen.getByRole("link", { name: "Create tag" })).toBeTruthy();
  });
});
