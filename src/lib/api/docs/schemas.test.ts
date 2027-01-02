import { describe, expect, it } from "vitest";

import {
  ApiEventPayloadSchema,
  ArticleSummarySchema,
  FeedSchema,
  ReadingPositionSchema,
  TagSchema,
  TimelineSchema,
} from "@/lib/api/docs/schemas";
import {
  serializeArticleSummary,
  serializeFeed,
  serializeReadingPosition,
  serializeTag,
  serializeTimeline,
} from "@/lib/api/serializers";

describe("response schemas accept real serializer output", () => {
  it("ArticleSummarySchema", () => {
    const wire = serializeArticleSummary({
      id: 1,
      feedId: 2,
      name: "Title",
      identifier: "guid",
      date: new Date(),
      author: "Ada",
      icon: null,
      read: false,
      starred: false,
      createdAt: new Date(),
      updatedAt: new Date(),
      // Remaining Article columns not read by serializeArticleSummary:
      plainText: "",
    } as never);
    expect(() => ArticleSummarySchema.parse(wire)).not.toThrow();
  });

  it("FeedSchema", () => {
    const wire = serializeFeed(
      {
        id: 1,
        name: "Feed",
        aggregator: "full_website",
        identifier: "",
        enabled: true,
        dailyLimit: 20,
        updateIntervalMinutes: 30,
        concurrency: 4,
        logoImageHash: null,
        updatedAt: new Date(),
      } as never,
      [1, 2],
    );
    expect(() => FeedSchema.parse(wire)).not.toThrow();
  });

  it("TagSchema", () => {
    const wire = serializeTag({ id: 1, name: "News", color: "red" } as never);
    expect(() => TagSchema.parse(wire)).not.toThrow();
  });

  it("ReadingPositionSchema, both populated and empty", () => {
    expect(() =>
      ReadingPositionSchema.parse(
        serializeReadingPosition({
          readingPositionArticleId: 5,
          readingPositionArticleCreatedAt: new Date(),
          readingPositionUpdatedAt: new Date(),
        }),
      ),
    ).not.toThrow();
    expect(() =>
      ReadingPositionSchema.parse(
        serializeReadingPosition({
          readingPositionArticleId: null,
          readingPositionArticleCreatedAt: null,
          readingPositionUpdatedAt: null,
        }),
      ),
    ).not.toThrow();
  });

  it("TimelineSchema, both with and without a position", () => {
    const timeline = { id: 1, name: "News", sortOrder: 0 };
    expect(() =>
      TimelineSchema.parse(
        serializeTimeline(
          {
            ...timeline,
            positionArticleId: 5,
            positionArticleCreatedAt: new Date(),
            positionUpdatedAt: new Date(),
          },
          [1, 2],
        ),
      ),
    ).not.toThrow();
    expect(() =>
      TimelineSchema.parse(
        serializeTimeline(
          {
            ...timeline,
            positionArticleId: null,
            positionArticleCreatedAt: null,
            positionUpdatedAt: null,
          },
          [],
        ),
      ),
    ).not.toThrow();
  });
});

describe("ApiEventPayloadSchema", () => {
  it("does not mistake a timelinePosition payload for a readingPosition one", () => {
    const payload = {
      timelineId: 3,
      articleId: 5,
      articleCreatedAt: "2026-08-10T12:05:00.000Z",
      updatedAt: "2026-08-15T09:30:00.000Z",
    };
    expect(ApiEventPayloadSchema.parse(payload)).toEqual(payload);
  });
});
