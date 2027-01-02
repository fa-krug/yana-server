"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { Suspense, use, useState, useTransition, type FormEvent } from "react";
import { toast } from "sonner";

import { TagSelect } from "@/components/tags/tag-select";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { TagDetailRow } from "@/lib/tags/queries";
import { createTimeline, updateTimeline } from "@/lib/timelines/actions";
import type { TimelineDetailRow } from "@/lib/timelines/queries";
import { attempt, type TimelinesKey } from "@/lib/timelines/result";
import { cn } from "@/lib/utils";

import { NeedsTags } from "./needs-tags";

/** `tags === undefined` is the "not loaded yet" state: the same controls, disabled. */
export function TimelineForm({
  timeline,
  tags,
}: {
  timeline?: TimelineDetailRow;
  tags?: TagDetailRow[];
}) {
  const t = useTranslations("timelines");
  const c = useTranslations("common");
  const router = useRouter();

  const [name, setName] = useState(timeline?.name ?? "");
  const [tagIds, setTagIds] = useState<string[]>(timeline?.tagIds.map(String) ?? []);
  const [saving, start] = useTransition();
  const busy = tags === undefined || saving;

  // Without the tags that were deleted while the form was open. They have no
  // badge to remove them by, and would make every further save fail.
  const selectedTagIds = tagIds.filter((id) => tags?.some((tag) => String(tag.id) === id));

  function failed(errorKey: TimelinesKey | undefined): void {
    toast.error(t(errorKey ?? "saveFailed"));
    if (errorKey === "tagNotFound") router.refresh();
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const input = { name, tagIds: selectedTagIds.map(Number) };

    start(async () => {
      if (timeline) {
        const result = await attempt(() => updateTimeline(timeline.id, input));
        if (!result.ok) return failed(result.errorKey);
        toast.success(t("form.saved"));
        router.replace("/timelines");
        return;
      }

      const result = await attempt(() => createTimeline(input));
      if (!result.ok) return failed(result.errorKey);
      toast.success(t("form.created"));
      router.replace("/timelines");
    });
  }

  return (
    <form onSubmit={submit} className="max-w-md space-y-6">
      <div className="grid gap-2">
        <Label htmlFor="timeline-name">{t("form.name")}</Label>
        <Input
          id="timeline-name"
          required
          autoComplete="off"
          value={name}
          onChange={(event) => setName(event.target.value)}
          disabled={busy}
        />
      </div>

      <div className="grid gap-2">
        <Label htmlFor="timeline-tags">{t("form.tags")}</Label>
        <TagSelect
          id="timeline-tags"
          tags={tags ?? []}
          value={selectedTagIds}
          onValueChange={setTagIds}
          placeholder={t("form.tagsPlaceholder")}
          disabled={busy || tags.length === 0}
          // Grows with the selection: the tags are what makes up a timeline,
          // so all of them have to be visible.
          className="min-h-8 w-full py-1 data-[size=default]:h-auto *:data-[slot=select-value]:line-clamp-none"
        />
        {tags?.length === 0 ? (
          <NeedsTags />
        ) : (
          <p className="text-sm text-muted-foreground">{t("form.tagsHelp")}</p>
        )}
      </div>

      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        <Button type="submit" disabled={busy || tags.length === 0} className="w-full sm:w-auto">
          {timeline ? t("form.save") : t("form.create")}
        </Button>
        <Link
          href="/timelines"
          className={cn(buttonVariants({ variant: "outline" }), "w-full sm:w-auto")}
        >
          {c("cancel")}
        </Link>
      </div>
    </form>
  );
}

function NewTimelineResolved({ tagsPromise }: { tagsPromise: Promise<TagDetailRow[]> }) {
  return <TimelineForm tags={use(tagsPromise)} />;
}

/** What `/timelines/new` renders. */
export function NewTimelineSection({ tagsPromise }: { tagsPromise: Promise<TagDetailRow[]> }) {
  return (
    <Suspense fallback={<TimelineForm />}>
      <NewTimelineResolved tagsPromise={tagsPromise} />
    </Suspense>
  );
}
