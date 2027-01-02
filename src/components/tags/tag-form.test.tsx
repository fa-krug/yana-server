import { fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { setRouter } from "@/test/next-navigation";
import { renderWithProviders } from "@/test/render";

import { TagForm } from "./tag-form";

const { createTag, updateTag, deleteTags } = vi.hoisted(() => ({
  createTag: vi.fn(),
  updateTag: vi.fn(),
  deleteTags: vi.fn(),
}));
vi.mock("@/lib/tags/actions", () => ({ createTag, updateTag, deleteTags }));

const { refresh, replace } = vi.hoisted(() => ({ refresh: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
setRouter({ refresh, replace });

const { toastError, toastSuccess } = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { error: toastError, success: toastSuccess, info: vi.fn() } }));

const { usage } = vi.hoisted(() => ({ usage: { feeds: 0, timelines: 0 } }));
vi.mock("./use-tag-usage", () => ({ useTagUsage: () => usage }));

function submit(name: string) {
  fireEvent.submit(screen.getByRole("button", { name }).closest("form")!);
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(usage, { feeds: 0, timelines: 0 });
  createTag.mockResolvedValue({ ok: true, id: 1 });
  updateTag.mockResolvedValue({ ok: true });
});

describe("<TagForm>", () => {
  it("creates a tag with the default color when no swatch was touched", async () => {
    renderWithProviders(<TagForm />);

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "News" } });
    submit("Create tag");

    await waitFor(() => expect(createTag).toHaveBeenCalled());
    expect(createTag).toHaveBeenCalledWith({ name: "News", color: "red" });
  });

  it("submits the swatch the operator picked", async () => {
    renderWithProviders(<TagForm />);

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "News" } });
    fireEvent.click(screen.getByRole("radio", { name: "Violet" }));
    submit("Create tag");

    await waitFor(() => expect(createTag).toHaveBeenCalled());
    expect(createTag).toHaveBeenCalledWith({ name: "News", color: "violet" });
  });

  it("preselects the tag's own color when editing", () => {
    renderWithProviders(
      <TagForm
        tag={{
          id: 1,
          name: "News",
          color: "teal",
        }}
      />,
    );

    expect(screen.getByRole("radio", { name: "Teal" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("radio", { name: "Red" }).getAttribute("aria-checked")).toBe("false");
  });

  it("says which timelines deleting the tag affects, and only if there are any", () => {
    const tag = { id: 1, name: "News", color: "teal" };
    const { unmount } = renderWithProviders(<TagForm tag={tag} />);
    expect(screen.queryByText(/timeline/i)).toBeNull();
    unmount();

    Object.assign(usage, { feeds: 3, timelines: 2 });
    renderWithProviders(<TagForm tag={tag} />);
    expect(screen.getByText(/removed from 3 feeds/)).toBeTruthy();
    expect(screen.getByText(/This affects 2 timelines\./)).toBeTruthy();
  });

  it("returns to the list once an edit is saved", async () => {
    renderWithProviders(<TagForm tag={{ id: 1, name: "News", color: "teal" }} />);

    submit("Save tag");

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/tags"));
    expect(updateTag).toHaveBeenCalledWith(1, { name: "News", color: "teal" });
  });

  it("stays on the form when an edit could not be saved", async () => {
    updateTag.mockResolvedValue({ ok: false });
    renderWithProviders(<TagForm tag={{ id: 1, name: "News", color: "teal" }} />);

    submit("Save tag");

    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(replace).not.toHaveBeenCalled();
  });

  it("renders the real name field and colour picker, disabled, while pending", () => {
    // The defect this migration exists to fix: `/tags/new`'s fallback used to
    // be the unrelated generic table skeleton. The real chassis now renders
    // disabled instead, with no value -- see `/tags/new/loading.tsx`.
    renderWithProviders(<TagForm pending />);

    const name = screen.getByLabelText("Name") as HTMLInputElement;
    expect(name.disabled).toBe(true);
    expect(name.value).toBe("");

    for (const swatch of screen.getAllByRole("radio")) {
      expect((swatch as HTMLButtonElement).disabled).toBe(true);
    }

    expect((screen.getByRole("button", { name: "Create tag" }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });
});
