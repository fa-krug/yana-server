import { asc, eq } from "drizzle-orm";
import { connection } from "next/server";

import { ApiError, apiErrorResponse, requireApiUser } from "@/lib/api/auth";
import { serializeTimeline } from "@/lib/api/serializers";
import { getDb } from "@/lib/db/client";
import { timelines, timelineTags } from "@/lib/db/schema";

/**
 * The native client's timeline list: definitions and reading positions
 * together, so a sync pass gains one request rather than one per timeline.
 * The built-in "All" timeline is not in it -- it is not a row (see the schema
 * comment), and its position stays at `/api/v1/reading-position`.
 *
 * `await connection()` must be the literal first statement, ahead of
 * `requireApiUser()` -- see the `connection()` bullet in the root CLAUDE.md:
 * this route has no other Dynamic API call in its path (no cookie/header
 * read is guaranteed -- a Bearer-token caller never touches `next/headers`),
 * so nothing else would opt it out of prerendering.
 */
export async function GET(request: Request): Promise<Response> {
  await connection();

  try {
    const user = await requireApiUser(request);
    const db = getDb();

    const timelineRows = db
      .select()
      .from(timelines)
      .where(eq(timelines.userId, user.id))
      .orderBy(asc(timelines.sortOrder), asc(timelines.id))
      .all();

    // One query for every timeline's tags, not one per timeline.
    const tagRows = db
      .select({ timelineId: timelineTags.timelineId, tagId: timelineTags.tagId })
      .from(timelineTags)
      .innerJoin(timelines, eq(timelineTags.timelineId, timelines.id))
      .where(eq(timelines.userId, user.id))
      .orderBy(asc(timelineTags.tagId))
      .all();

    const tagIdsByTimeline = Map.groupBy(tagRows, (row) => row.timelineId);

    return Response.json({
      timelines: timelineRows.map((timeline) =>
        serializeTimeline(
          timeline,
          (tagIdsByTimeline.get(timeline.id) ?? []).map((row) => row.tagId),
        ),
      ),
    });
  } catch (error) {
    if (error instanceof ApiError) return apiErrorResponse(error);
    throw error;
  }
}
