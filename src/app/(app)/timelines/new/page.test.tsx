import { act, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { renderWithProviders } from "@/test/render";

/** A request-time no-op, which throws outside a request. See `/tags/new`'s page test. */
vi.mock("next/server", () => ({ connection: () => Promise.resolve(undefined) }));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/lib/timelines/actions", () => ({}));
vi.mock("@/lib/tags/queries", () => ({
  listTagChoices: vi.fn(async () => [{ id: 1, name: "News", color: "red" }]),
}));

import NewTimelinePage from "./page";

describe("/timelines/new page", () => {
  it("returns its element tree synchronously", () => {
    expect(NewTimelinePage()).not.toBeInstanceOf(Promise);
  });

  it("renders an empty form offering the user's tags", async () => {
    await act(async () => {
      renderWithProviders(NewTimelinePage());
    });

    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("");
    screen.getByLabelText("Tags").click();
    expect(await screen.findByRole("option", { name: "News" })).toBeTruthy();
  });
});
