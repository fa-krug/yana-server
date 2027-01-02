"use client";

import { Suspense, use } from "react";

import { SetBreadcrumbTitle } from "@/components/breadcrumb-title";
import { RecordNotFound } from "@/components/record-not-found";
import type { TagDetailRow } from "@/lib/tags/queries";
import type { TimelineDetailRow } from "@/lib/timelines/queries";

import { DeleteTimelineSection } from "./delete-timeline-section";
import { TimelineForm } from "./timeline-form";

type Promises = {
  /** `null` for a missing id, a non-numeric one, or another user's timeline. */
  timelinePromise: Promise<TimelineDetailRow | null>;
  tagsPromise: Promise<TagDetailRow[]>;
};

function EditTimelineResolved({ timelinePromise, tagsPromise }: Promises) {
  const timeline = use(timelinePromise);
  const tags = use(tagsPromise);

  if (!timeline) return <RecordNotFound />;

  return (
    <div className="space-y-8">
      <SetBreadcrumbTitle title={timeline.name} />
      <TimelineForm timeline={timeline} tags={tags} />
      <DeleteTimelineSection timeline={timeline} />
    </div>
  );
}

/** What `/timelines/[id]` renders. */
export function EditTimelineSection(props: Promises) {
  return (
    <Suspense fallback={<TimelineForm />}>
      <EditTimelineResolved {...props} />
    </Suspense>
  );
}
