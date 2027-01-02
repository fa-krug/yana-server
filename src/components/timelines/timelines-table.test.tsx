import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { setRouter } from "@/test/next-navigation";
import { renderWithProviders } from "@/test/render";

import { TimelinesSection, TimelinesTable } from "./timelines-table";

const { deleteTimelines, reorderTimelines } = vi.hoisted(() => ({
  deleteTimelines: vi.fn(),
  reorderTimelines: vi.fn(),
}));
vi.mock("@/lib/timelines/actions", () => ({ deleteTimelines, reorderTimelines }));

const { refresh } = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
setRouter({ refresh });

const { toastError, toastSuccess } = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { error: toastError, success: toastSuccess, info: vi.fn() } }));

const news = { id: 1, name: "News", color: "red" };
const rows = [
  { id: 10, name: "Keep up", tags: [news, { id: 2, name: "Tech", color: "blue" }] },
  { id: 11, name: "Can wait", tags: [news] },
  { id: 12, name: "Lost its tags", tags: [] },
];

const shownNames = () =>
  screen
    .getAllByRole("link")
    .filter((link) => link.getAttribute("href")?.startsWith("/timelines/"))
    .map((link) => link.textContent);

const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

beforeEach(() => {
  vi.clearAllMocks();
  deleteTimelines.mockResolvedValue({ ok: true, deleted: 1 });
  reorderTimelines.mockResolvedValue({ ok: true });
});

describe("<TimelinesTable>", () => {
  it("lists the timelines in the given order, each with its tags", () => {
    renderWithProviders(<TimelinesTable rows={rows} />);

    expect(shownNames()).toEqual(["Keep up", "Can wait", "Lost its tags"]);
    const first = screen.getByRole("link", { name: "Keep up" }).closest("tr")!;
    expect(first.textContent).toContain("News");
    expect(first.textContent).toContain("Tech");
  });

  it("points out a timeline without tags, and only that one", () => {
    renderWithProviders(<TimelinesTable rows={rows} />, { locale: "de" });

    const notice = screen.getByText("Leer, bis ein Tag hinzugefügt wird.");
    expect(notice.closest("tr")!.textContent).toContain("Lost its tags");
  });

  it("explains timelines and offers to create one when there is none", () => {
    renderWithProviders(<TimelinesTable rows={[]} hasTags />);

    expect(screen.getByText("No timelines yet")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Create timeline" }).getAttribute("href")).toBe(
      "/timelines/new",
    );
    expect(screen.queryByRole("link", { name: "Create tag" })).toBeNull();
  });

  it("points to creating a tag first when there is none of those either", () => {
    renderWithProviders(<TimelinesTable rows={[]} hasTags={false} />);

    expect(screen.getByRole("link", { name: "Create tag" }).getAttribute("href")).toBe("/tags/new");
    expect(screen.queryByRole("link", { name: "Create timeline" })).toBeNull();
  });

  describe("reordering", () => {
    it("shows a move at once and sends the complete order", async () => {
      let finish!: (result: { ok: true }) => void;
      reorderTimelines.mockReturnValue(new Promise((resolve) => (finish = resolve)));
      renderWithProviders(<TimelinesTable rows={rows} />);

      await act(async () => press("Move Can wait up"));

      expect(shownNames()).toEqual(["Can wait", "Keep up", "Lost its tags"]);
      expect(reorderTimelines).toHaveBeenCalledWith([11, 10, 12]);
      expect(screen.getByRole("status").textContent).toBe("Can wait is now number 1 of 3.");
      await act(async () => finish({ ok: true }));
    });

    it("builds a second move on the first, even before that one was saved", async () => {
      const finish: (() => void)[] = [];
      reorderTimelines.mockImplementation(
        () => new Promise((resolve) => finish.push(() => resolve({ ok: true }))),
      );
      renderWithProviders(<TimelinesTable rows={rows} />);

      await act(async () => press("Move Lost its tags up"));
      await act(async () => press("Move Lost its tags up"));

      expect(reorderTimelines).toHaveBeenLastCalledWith([12, 10, 11]);
      await act(async () => finish.forEach((resolve) => resolve()));
    });

    it("does nothing past either end, and keeps those buttons focusable", () => {
      renderWithProviders(<TimelinesTable rows={rows} />);

      for (const name of ["Move Keep up up", "Move Lost its tags down"]) {
        const button = screen.getByRole("button", { name }) as HTMLButtonElement;
        expect(button.getAttribute("aria-disabled")).toBe("true");
        expect(button.disabled).toBe(false);
        fireEvent.click(button);
      }
      expect(reorderTimelines).not.toHaveBeenCalled();
    });

    it("restores the order, says why and refreshes when the list was out of date", async () => {
      reorderTimelines.mockResolvedValue({ ok: false, errorKey: "orderOutdated" });
      renderWithProviders(<TimelinesTable rows={rows} />, { locale: "de" });

      press("Can wait nach oben verschieben");

      await waitFor(() => expect(refresh).toHaveBeenCalled());
      expect(toastError).toHaveBeenCalledWith(
        "Deine Timelines haben sich inzwischen geändert. Die Liste ist jetzt wieder aktuell, versuche es also erneut.",
      );
      await waitFor(() => expect(shownNames()).toEqual(["Keep up", "Can wait", "Lost its tags"]));
    });
  });

  describe("deleting", () => {
    function selectFirst() {
      fireEvent.click(screen.getAllByRole("checkbox", { name: "Select this row" })[0]);
      press("Delete");
      return within(screen.getByRole("alertdialog"));
    }

    it("asks first, saying what is kept", async () => {
      renderWithProviders(<TimelinesTable rows={rows} />);
      const dialog = selectFirst();

      expect(dialog.getByText(/Your feeds, articles and tags are kept\./)).toBeTruthy();
      expect(deleteTimelines).not.toHaveBeenCalled();

      fireEvent.click(dialog.getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("1 timeline deleted"));
      expect(deleteTimelines).toHaveBeenCalledWith([10]);
      expect(refresh).toHaveBeenCalled();
    });

    it("keeps the dialog and the selection when it fails", async () => {
      deleteTimelines.mockResolvedValue({ ok: false, errorKey: "requestFailed", deleted: 0 });
      renderWithProviders(<TimelinesTable rows={rows} />);
      fireEvent.click(selectFirst().getByRole("button", { name: "Delete" }));

      await waitFor(() => expect(toastError).toHaveBeenCalled());
      expect(screen.getByRole("alertdialog")).toBeTruthy();
      expect(screen.getByText("1 selected")).toBeTruthy();
    });
  });
});

describe("<TimelinesSection>", () => {
  it("shows the real header while loading, and claims nothing about the list", async () => {
    let resolve!: (value: typeof rows) => void;
    const timelinesPromise = new Promise<typeof rows>((done) => (resolve = done));
    await act(async () => {
      renderWithProviders(
        <TimelinesSection
          timelinesPromise={timelinesPromise}
          hasTagsPromise={Promise.resolve(true)}
        />,
      );
    });

    expect(screen.getByRole("columnheader", { name: "Order" })).toBeTruthy();
    expect(screen.queryByText("No timelines yet")).toBeNull();

    await act(async () => resolve(rows));
    expect(shownNames()).toHaveLength(3);
  });
});
