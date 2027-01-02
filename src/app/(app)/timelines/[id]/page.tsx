import { connection } from "next/server";

import { EditTimelineSection } from "@/components/timelines/edit-timeline-section";
import { listTagChoices } from "@/lib/tags/queries";
import { getTimeline } from "@/lib/timelines/queries";

/**
 * Awaits nothing, like every page in this group (see
 * `src/app/(app)/settings/page.tsx`), so a missing, non-numeric or foreign id
 * renders a not-found state rather than answering 404, as on `/tags/[id]`.
 */
export default function EditTimelinePage({ params }: { params: Promise<{ id: string }> }) {
  // Called, not awaited: opts the route out of prerendering.
  connection();

  const timelinePromise = params.then(({ id }) => {
    const parsed = Number(id);
    return Number.isInteger(parsed) ? getTimeline(parsed) : null;
  });

  return <EditTimelineSection timelinePromise={timelinePromise} tagsPromise={listTagChoices()} />;
}
