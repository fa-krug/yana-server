import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { setRouter } from "@/test/next-navigation";
import { renderWithProviders } from "@/test/render";

import { NewTimelineSection, TimelineForm } from "./timeline-form";

const { createTimeline, updateTimeline } = vi.hoisted(() => ({
  createTimeline: vi.fn(),
  updateTimeline: vi.fn(),
}));
vi.mock("@/lib/timelines/actions", () => ({ createTimeline, updateTimeline }));

const { refresh, replace } = vi.hoisted(() => ({ refresh: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => import("@/test/next-navigation"));
setRouter({ refresh, replace });

const { toastError, toastSuccess } = vi.hoisted(() => ({
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { error: toastError, success: toastSuccess } }));

const tags = [
  { id: 1, name: "News", color: "red" },
  { id: 2, name: "Tech", color: "blue" },
];
const timeline = { id: 7, name: "Keep up", tagIds: [1, 2] };

const nameField = () => screen.getByLabelText("Name") as HTMLInputElement;
const submitButton = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const submit = (name: string) => fireEvent.submit(submitButton(name).closest("form")!);

/** See `choose()` in `src/components/ai/provider-section.test.tsx` for the pointerDown. */
function chooseTag(name: string): void {
  fireEvent.click(screen.getByLabelText("Tags"));
  const option = screen.getByRole("option", { name });
  fireEvent.pointerDown(option);
  fireEvent.click(option);
}

beforeEach(() => {
  vi.clearAllMocks();
  createTimeline.mockResolvedValue({ ok: true, id: 1 });
  updateTimeline.mockResolvedValue({ ok: true });
});

describe("<TimelineForm>", () => {
  it("creates a timeline with the chosen tags and returns to the list", async () => {
    renderWithProviders(<TimelineForm tags={tags} />);

    fireEvent.change(nameField(), { target: { value: "Keep up" } });
    chooseTag("Tech");
    submit("Create timeline");

    await waitFor(() => expect(replace).toHaveBeenCalledWith("/timelines"));
    expect(createTimeline).toHaveBeenCalledWith({ name: "Keep up", tagIds: [2] });
    expect(toastSuccess).toHaveBeenCalledWith("Timeline created");
  });

  it("starts from the timeline's own name and tags when editing, and returns to the list", async () => {
    renderWithProviders(<TimelineForm timeline={timeline} tags={tags} />);

    expect(nameField().value).toBe("Keep up");
    const chosen = screen.getByLabelText("Tags").querySelector('[data-slot="select-value"]');
    expect(chosen?.textContent).toBe("NewsTech");
    fireEvent.change(nameField(), { target: { value: "Daily" } });
    submit("Save timeline");

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith("Timeline saved"));
    expect(updateTimeline).toHaveBeenCalledWith(7, { name: "Daily", tagIds: [1, 2] });
    expect(replace).toHaveBeenCalledWith("/timelines");
  });

  it("shows the action's own reason for refusing, in the user's language", async () => {
    createTimeline.mockResolvedValue({ ok: false, errorKey: "tagRequired" });
    renderWithProviders(<TimelineForm tags={tags} />, { locale: "de" });

    submit("Timeline anlegen");

    await waitFor(() => expect(toastError).toHaveBeenCalledWith("Wähle mindestens einen Tag aus."));
    expect(replace).not.toHaveBeenCalled();
  });

  it("reloads the tags when one of them is gone, and no longer submits it", async () => {
    updateTimeline.mockResolvedValueOnce({ ok: false, errorKey: "tagNotFound" });
    const { unmount } = renderWithProviders(<TimelineForm timeline={timeline} tags={tags} />);
    submit("Save timeline");
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    unmount();

    renderWithProviders(<TimelineForm timeline={timeline} tags={[tags[0]]} />);
    submit("Save timeline");
    await waitFor(() =>
      expect(updateTimeline).toHaveBeenLastCalledWith(7, { name: "Keep up", tagIds: [1] }),
    );
  });

  it("points to creating a tag when there is none to choose", () => {
    renderWithProviders(<TimelineForm tags={[]} />);

    expect(screen.getByRole("link", { name: "Create tag" }).getAttribute("href")).toBe("/tags/new");
    expect(submitButton("Create timeline").disabled).toBe(true);
  });
});

describe("<NewTimelineSection>", () => {
  it("renders the same form, disabled, until the tags arrive", async () => {
    let resolve!: (value: typeof tags) => void;
    const tagsPromise = new Promise<typeof tags>((done) => (resolve = done));
    await act(async () => {
      renderWithProviders(<NewTimelineSection tagsPromise={tagsPromise} />);
    });

    expect(nameField().disabled).toBe(true);
    expect(submitButton("Create timeline").disabled).toBe(true);
    // Not known yet, so not claimed.
    expect(screen.queryByRole("link", { name: "Create tag" })).toBeNull();

    await act(async () => resolve(tags));
    expect(nameField().disabled).toBe(false);
  });
});
