import type { Article, Feed, Tag, Timeline, UserSettings } from "@/lib/db/schema";
import type { z } from "zod";

import type {
  ArticleSummarySchema,
  FeedSchema,
  ReadingPositionSchema,
  TagSchema,
  TimelinePositionSchema,
  TimelineSchema,
} from "@/lib/api/docs/schemas";

export type ArticleSummaryWire = z.infer<typeof ArticleSummarySchema>;

/**
 * The columns `serializeArticleSummary` actually reads. Typed as a `Pick`
 * rather than the whole `Article` so `syncArticles` can hand it a narrowed
 * `.select({...})` -- the point of that narrowing being that `plainText`, the
 * largest column on the table, is never read off disk for
 * rows whose wire format contains neither. A full `Article` row still
 * satisfies this, so callers that already have one need no change.
 */
export type ArticleSummarySource = Pick<
  Article,
  | "id"
  | "feedId"
  | "name"
  | "identifier"
  | "date"
  | "author"
  | "icon"
  | "read"
  | "starred"
  | "createdAt"
  | "updatedAt"
>;

export function serializeArticleSummary(article: ArticleSummarySource): ArticleSummaryWire {
  return {
    id: article.id,
    feedId: article.feedId,
    name: article.name,
    identifier: article.identifier,
    date: article.date.toISOString(),
    author: article.author,
    icon: article.icon,
    read: article.read,
    starred: article.starred,
    createdAt: article.createdAt.toISOString(),
    updatedAt: article.updatedAt.toISOString(),
  };
}

export type FeedWire = z.infer<typeof FeedSchema>;

export function serializeFeed(feed: Feed, tagIds: number[]): FeedWire {
  return {
    id: feed.id,
    name: feed.name,
    aggregator: feed.aggregator,
    identifier: feed.identifier,
    enabled: feed.enabled,
    dailyLimit: feed.dailyLimit,
    updateIntervalMinutes: feed.updateIntervalMinutes,
    concurrency: feed.concurrency,
    tagIds,
    logoImageHash: feed.logoImageHash,
    updatedAt: feed.updatedAt.toISOString(),
  };
}

export type TagWire = z.infer<typeof TagSchema>;

export function serializeTag(tag: Tag): TagWire {
  return { id: tag.id, name: tag.name, color: tag.color };
}

export type ReadingPositionWire = z.infer<typeof ReadingPositionSchema>;

/**
 * `settings` is typed to the three columns this needs rather than the whole
 * `UserSettings` row, so a caller can pass either a full row (`GET`) or the
 * narrower `.select({...})` projection `PATCH` re-reads after its `UPDATE`
 * (`src/app/api/v1/reading-position/route.ts`) without a cast.
 */
export function serializeReadingPosition(
  settings: Pick<
    UserSettings,
    "readingPositionArticleId" | "readingPositionArticleCreatedAt" | "readingPositionUpdatedAt"
  >,
): ReadingPositionWire {
  return {
    articleId: settings.readingPositionArticleId,
    articleCreatedAt: settings.readingPositionArticleCreatedAt?.toISOString() ?? null,
    updatedAt: settings.readingPositionUpdatedAt?.toISOString() ?? null,
  };
}

export type TimelinePositionWire = z.infer<typeof TimelinePositionSchema>;

type TimelinePositionSource = Pick<
  Timeline,
  "positionArticleId" | "positionArticleCreatedAt" | "positionUpdatedAt"
>;

/**
 * The position route writes all three columns together, so a partly-null
 * position never occurs; treating one as "no position" is what lets every
 * field on the wire be non-null.
 */
export function serializeTimelinePosition(
  timeline: TimelinePositionSource,
): TimelinePositionWire | null {
  const { positionArticleId, positionArticleCreatedAt, positionUpdatedAt } = timeline;
  if (positionArticleId === null || !positionArticleCreatedAt || !positionUpdatedAt) return null;
  return {
    articleId: positionArticleId,
    articleCreatedAt: positionArticleCreatedAt.toISOString(),
    updatedAt: positionUpdatedAt.toISOString(),
  };
}

export type TimelineWire = z.infer<typeof TimelineSchema>;

export function serializeTimeline(
  timeline: Pick<Timeline, "id" | "name" | "sortOrder"> & TimelinePositionSource,
  tagIds: number[],
): TimelineWire {
  return {
    id: timeline.id,
    name: timeline.name,
    tagIds,
    sortOrder: timeline.sortOrder,
    position: serializeTimelinePosition(timeline),
  };
}
