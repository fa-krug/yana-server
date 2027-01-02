import { and, asc, eq } from "drizzle-orm";

import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/client";
import { tags, timelines, timelineTags, type Tag, type Timeline } from "@/lib/db/schema";

export type TimelineListRow = Pick<Timeline, "id" | "name"> & {
  /** Empty when every tag the timeline had has been deleted. */
  tags: Pick<Tag, "id" | "name" | "color">[];
};

/**
 * Every timeline the signed-in user has, in display order.
 *
 * Unlike `listTags()` this takes no `ListParams`: the order is the user's own
 * rather than a sortable column, and `reorderTimelines()` needs the complete
 * list, which a page or a search result would not be.
 */
export async function listTimelines(): Promise<TimelineListRow[]> {
  const session = await requireUser();
  const db = getDb();

  const rows = db
    .select({ id: timelines.id, name: timelines.name })
    .from(timelines)
    .where(eq(timelines.userId, session.id))
    .orderBy(asc(timelines.sortOrder), asc(timelines.id))
    .all();

  const tagRows = db
    .select({
      timelineId: timelineTags.timelineId,
      id: tags.id,
      name: tags.name,
      color: tags.color,
    })
    .from(timelineTags)
    .innerJoin(timelines, eq(timelineTags.timelineId, timelines.id))
    .innerJoin(tags, eq(timelineTags.tagId, tags.id))
    .where(eq(timelines.userId, session.id))
    .orderBy(asc(tags.name), asc(tags.id))
    .all();

  const tagsByTimeline = Map.groupBy(tagRows, (row) => row.timelineId);

  return rows.map((row) => ({
    ...row,
    tags: (tagsByTimeline.get(row.id) ?? []).map(({ id, name, color }) => ({ id, name, color })),
  }));
}

/** The columns the edit form renders, for the same reason as `TagDetailRow`. */
export type TimelineDetailRow = Pick<Timeline, "id" | "name"> & { tagIds: number[] };

export async function getTimeline(id: number): Promise<TimelineDetailRow | null> {
  const session = await requireUser();
  const db = getDb();

  const row = db
    .select({ id: timelines.id, name: timelines.name })
    .from(timelines)
    .where(and(eq(timelines.id, id), eq(timelines.userId, session.id)))
    .get();
  if (!row) return null;

  const tagRows = db
    .select({ tagId: timelineTags.tagId })
    .from(timelineTags)
    .where(eq(timelineTags.timelineId, id))
    .orderBy(asc(timelineTags.tagId))
    .all();

  return { ...row, tagIds: tagRows.map((tag) => tag.tagId) };
}
