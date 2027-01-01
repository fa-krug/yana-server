import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { BreadcrumbTitleProvider } from "@/components/breadcrumb-title";
import { RouteBreadcrumbs } from "@/components/route-breadcrumbs";
import { setPathname, setRouter } from "@/test/next-navigation";
import { renderWithProviders } from "@/test/render";

import { EditTimelineSection } from "./edit-timeline-section";

const { deleteTimelines } = vi.hoisted(() => ({ deleteTimelines: vi.fn() }));
vi.mock("@/lib/timelines/actions", () => ({
  createTimeline: vi.fn(),
  updateTimeline: vi.fn(),
  deleteTimelines,
}));

const { replace } = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
setRouter({ replace });

const { toastError, toastSuccess } = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { error: toastError, success: toastSuccess, info: vi.fn() } }));

async function renderSection() {
  setPathname("/timelines/7");
  await act(async () => {
    renderWithProviders(
      <BreadcrumbTitleProvider>
        <RouteBreadcrumbs />
        <EditTimelineSection
          timelinePromise={Promise.resolve({ id: 7, name: "Keep up", tagIds: [1] })}
          tagsPromise={Promise.resolve([{ id: 1, name: "News", color: "red" }])}
        />
      </BreadcrumbTitleProvider>,
    );
  });
}

function confirmDelete() {
  fireEvent.click(screen.getByRole("button", { name: "Delete timeline" }));
  const dialog = within(screen.getByRole("alertdialog"));
  expect(
    dialog.getByText(
      "Keep up and its reading position will be deleted. Your feeds, articles and tags are kept.",
    ),
  ).toBeTruthy();
  expect(deleteTimelines).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
}

beforeEach(() => vi.clearAllMocks());

describe("<EditTimelineSection>", () => {
  it("renders the form, and names the timeline in the breadcrumb", async () => {
    await renderSection();

    expect(screen.getByDisplayValue("Keep up")).toBeTruthy();
    expect(screen.getByRole("navigation").textContent).toBe("TimelinesKeep up");
  });

  it("deletes the timeline after a confirmation and returns to the list", async () => {
    deleteTimelines.mockResolvedValue({ ok: true, deleted: 1 });
    await renderSection();
    confirmDelete();

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/timelines"));
    expect(deleteTimelines).toHaveBeenCalledWith([7]);
    expect(toastSuccess).toHaveBeenCalledWith("1 timeline deleted");
  });

  it("stays, with the dialog open, when deleting fails", async () => {
    deleteTimelines.mockResolvedValue({ ok: false, errorKey: "requestFailed", deleted: 0 });
    await renderSection();
    confirmDelete();

    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
  });
});
