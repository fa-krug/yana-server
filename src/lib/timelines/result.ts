import type { NamespaceKey } from "@/i18n/next-intl";
import { attemptIn, type ActionResult } from "@/lib/attempt";

export type TimelinesKey = NamespaceKey<"timelines">;

export type TimelinesResult = ActionResult<"timelines">;

export type CreateTimelineResult = TimelinesResult & { id?: number };

export type DeleteTimelinesResult = TimelinesResult & { deleted: number };

export const attempt = attemptIn("timelines", {
  sessionEnded: "sessionEnded",
  requestFailed: "requestFailed",
});
