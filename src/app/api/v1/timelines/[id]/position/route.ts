import { and, eq, inArray } from "drizzle-orm";

import { ApiError, apiErrorResponse, requireApiUser } from "@/lib/api/auth";
import { TimelinePositionPatchBodySchema } from "@/lib/api/docs/schemas";
import { publishUserEvent } from "@/lib/api/events";
import { serializeTimelinePosition } from "@/lib/api/serializers";
import { writeTransaction } from "@/lib/db/client";
import { articles, feeds, timelines } from "@/lib/db/schema";

/**
 * One timeline's counterpart to `PATCH /api/v1/reading-position`, with the
 * same rules: the server's own clock, last-writer-wins, and a `not_found` --
 * never a 403 -- for a timeline or an article that isn't the caller's.
 *
 * **The article's feed does not have to be in the timeline.** A feed can be
 * retagged, or the timeline edited, between the client reading an article and
 * this push arriving; refusing it would strand a position the client has
 * already moved to. A position is a place in the shared order, so it stays
 * meaningful either way.
 *
 * Publishes `timelinePosition` after the commit, not `readingPosition` with an
 * extra field -- see `src/lib/api/events.ts` for why that distinction matters.
 */
export async function PATCH(
  request: Request,
  ctx: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const user = await requireApiUser(request);

    const { id } = await ctx.params;
    const timelineId = Number(id);
    if (!Number.isInteger(timelineId)) throw new ApiError(404, "not_found");

    const json = await request.json().catch(() => null);
    const parsed = TimelinePositionPatchBodySchema.safeParse(json);
    if (!parsed.success) {
      throw new ApiError(400, "invalid_body", "articleId is required.");
    }
    const { articleId } = parsed.data;

    const updated = writeTransaction((tx) => {
      const userFeedIds = tx.select({ id: feeds.id }).from(feeds).where(eq(feeds.userId, user.id));
      const article = tx
        .select({ createdAt: articles.createdAt })
        .from(articles)
        .where(and(eq(articles.id, articleId), inArray(articles.feedId, userFeedIds)))
        .get();
      if (!article) return null;

      return (
        tx
          .update(timelines)
          .set({
            positionArticleId: articleId,
            positionArticleCreatedAt: article.createdAt,
            positionUpdatedAt: new Date(),
          })
          .where(and(eq(timelines.id, timelineId), eq(timelines.userId, user.id)))
          // The stored values, not the ones just passed in: the columns
          // truncate to whole seconds, and the response and the event must
          // agree with what a later `GET /api/v1/timelines` returns.
          .returning({
            positionArticleId: timelines.positionArticleId,
            positionArticleCreatedAt: timelines.positionArticleCreatedAt,
            positionUpdatedAt: timelines.positionUpdatedAt,
          })
          .get() ?? null
      );
    });

    const position = updated && serializeTimelinePosition(updated);
    if (!position) throw new ApiError(404, "not_found");

    publishUserEvent(user.id, {
      type: "timelinePosition",
      payload: { timelineId, ...position },
    });

    return Response.json(position);
  } catch (error) {
    if (error instanceof ApiError) return apiErrorResponse(error);
    throw error;
  }
}
