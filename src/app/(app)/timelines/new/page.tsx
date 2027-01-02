import { connection } from "next/server";

import { NewTimelineSection } from "@/components/timelines/timeline-form";
import { listTagChoices } from "@/lib/tags/queries";

/** Awaits nothing, like every page in this group (see `src/app/(app)/settings/page.tsx`). */
export default function NewTimelinePage() {
  // Called, not awaited: opts the route out of prerendering.
  connection();

  return <NewTimelineSection tagsPromise={listTagChoices()} />;
}
