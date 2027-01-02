import { connection } from "next/server";

import { TimelinesChrome } from "@/components/timelines/timelines-chrome";
import { TimelinesSection } from "@/components/timelines/timelines-table";
import { listTagChoices } from "@/lib/tags/queries";
import { listTimelines } from "@/lib/timelines/queries";

/**
 * Awaits nothing, like every page in this group (see
 * `src/app/(app)/settings/page.tsx`). It takes no `searchParams`, unlike the
 * other list pages: there is nothing to page, search or sort by, because
 * reordering needs the complete list in the user's own order.
 */
export default function TimelinesPage() {
  // Called, not awaited: opts the route out of prerendering.
  connection();

  return (
    <div className="space-y-4">
      <TimelinesChrome />
      <TimelinesSection
        timelinesPromise={listTimelines()}
        hasTagsPromise={listTagChoices().then((tags) => tags.length > 0)}
      />
    </div>
  );
}
