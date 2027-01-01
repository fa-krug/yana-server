import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyMigrationsAt } from "@/lib/db/test-support";

vi.mock("next/server", () => import("@/test/next-server"));

const PASSWORD = "correct horse battery staple";
const ARTICLE_CREATED_AT = new Date("2026-08-10T12:05:00.000Z");

describe("/api/v1/timelines", () => {
  let dbPath: string;
  let GET: typeof import("./route").GET;
  let PATCH: typeof import("./[id]/position/route").PATCH;
  let createUserWithPassword: typeof import("@/lib/auth/server").createUserWithPassword;
  let createDeviceSession: typeof import("@/lib/auth/server").createDeviceSession;
  let client: typeof import("@/lib/db/client");
  let schema: typeof import("@/lib/db/schema");
  let subscribeUserEvents: typeof import("@/lib/api/events").subscribeUserEvents;

  beforeEach(async () => {
    // A fresh module registry per test -- see the tags route test on why
    // `getDb()`'s module-level singleton needs it.
    vi.resetModules();
    const stamp = `${process.pid}-${Math.random().toString(36).slice(2)}`;
    dbPath = path.join(os.tmpdir(), `yana-timelines-route-${stamp}.db`);
    applyMigrationsAt(dbPath);
    process.env.DATABASE_PATH = dbPath;
    process.env.BETTER_AUTH_SECRET = "test-secret-not-used-outside-this-file-0123456789";

    ({ createUserWithPassword, createDeviceSession } = await import("@/lib/auth/server"));
    client = await import("@/lib/db/client");
    schema = await import("@/lib/db/schema");
    ({ subscribeUserEvents } = await import("@/lib/api/events"));
    ({ GET } = await import("./route"));
    ({ PATCH } = await import("./[id]/position/route"));
  });

  afterEach(() => fs.rmSync(dbPath, { force: true }));

  async function seedUser(email: string): Promise<{ id: string; token: string }> {
    const user = await createUserWithPassword({ email, password: PASSWORD });
    const { token } = await createDeviceSession(user.id, "Test");
    return { id: user.id, token };
  }

  function seedTag(userId: string, name: string): number {
    return client.writeTransaction(
      (tx) =>
        tx.insert(schema.tags).values({ name, userId }).returning({ id: schema.tags.id }).get().id,
    );
  }

  function seedTimeline(userId: string, name: string, sortOrder = 0, tagIds: number[] = []) {
    return client.writeTransaction((tx) => {
      const { id } = tx
        .insert(schema.timelines)
        .values({ name, userId, sortOrder })
        .returning({ id: schema.timelines.id })
        .get();
      for (const tagId of tagIds) {
        tx.insert(schema.timelineTags).values({ timelineId: id, tagId }).run();
      }
      return id;
    });
  }

  /** An article in a feed that carries no tag, so it is in none of the timelines. */
  function seedArticle(userId: string): number {
    return client.writeTransaction((tx) => {
      const feed = tx
        .insert(schema.feeds)
        .values({ name: "F", identifier: "https://x", userId })
        .returning({ id: schema.feeds.id })
        .get();
      return tx
        .insert(schema.articles)
        .values({
          name: "A",
          identifier: "a1",
          date: new Date(),
          createdAt: ARTICLE_CREATED_AT,
          feedId: feed.id,
        })
        .returning({ id: schema.articles.id })
        .get().id;
    });
  }

  async function list(token: string) {
    const response = await GET(
      new Request("https://example.com/api/v1/timelines", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    expect(response.status).toBe(200);
    return (await response.json()).timelines;
  }

  function patch(timelineId: number | string, body: unknown, token?: string) {
    return PATCH(
      new Request(`https://example.com/api/v1/timelines/${timelineId}/position`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          ...(token && { authorization: `Bearer ${token}` }),
        },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id: String(timelineId) }) },
    );
  }

  async function expectError(response: Response, status: number, code: string) {
    expect(response.status).toBe(status);
    expect((await response.json()).error.code).toBe(code);
  }

  describe("GET /api/v1/timelines", () => {
    it("401s with no Authorization header", async () => {
      await expectError(
        await GET(new Request("https://example.com/api/v1/timelines")),
        401,
        "unauthorized",
      );
    });

    it("returns an empty list with no timelines", async () => {
      const owner = await seedUser("o@example.com");
      expect(await list(owner.token)).toEqual([]);
    });

    it("returns only the caller's timelines, by sortOrder then id, each with its own tags", async () => {
      const owner = await seedUser("o@example.com");
      const other = await seedUser("o2@example.com");
      const news = seedTag(owner.id, "News");
      const tech = seedTag(owner.id, "Tech");
      const last = seedTimeline(owner.id, "Last", 2, [news]);
      const tieA = seedTimeline(owner.id, "Tie A", 1);
      const tieB = seedTimeline(owner.id, "Tie B", 1);
      const first = seedTimeline(owner.id, "First", 0, [tech, news]);
      seedTimeline(other.id, "Theirs", 0, [seedTag(other.id, "News")]);

      expect(await list(owner.token)).toEqual([
        { id: first, name: "First", tagIds: [news, tech], sortOrder: 0, position: null },
        { id: tieA, name: "Tie A", tagIds: [], sortOrder: 1, position: null },
        { id: tieB, name: "Tie B", tagIds: [], sortOrder: 1, position: null },
        { id: last, name: "Last", tagIds: [news], sortOrder: 2, position: null },
      ]);
    });

    it("keeps a timeline whose only tag was deleted", async () => {
      const owner = await seedUser("o@example.com");
      const tag = seedTag(owner.id, "News");
      const id = seedTimeline(owner.id, "Daily", 0, [tag]);

      client.writeTransaction((tx) => {
        tx.delete(schema.tags).where(eq(schema.tags.id, tag)).run();
      });

      expect(await list(owner.token)).toEqual([
        { id, name: "Daily", tagIds: [], sortOrder: 0, position: null },
      ]);
    });

    it("await connection() is the first statement, before requireApiUser()", () => {
      // Source order, because no black-box request can observe it -- see the
      // same test for the tags route.
      const routeSource = fs.readFileSync(path.join(__dirname, "route.ts"), "utf8");
      const connectionIndex = routeSource.indexOf("await connection();");
      const requireApiUserIndex = routeSource.indexOf("await requireApiUser(");
      expect(connectionIndex).toBeGreaterThan(-1);
      expect(connectionIndex).toBeLessThan(requireApiUserIndex);
    });
  });

  describe("PATCH /api/v1/timelines/[id]/position", () => {
    it("401s with no Authorization header", async () => {
      await expectError(await patch(1, { articleId: 1 }), 401, "unauthorized");
    });

    it("stores the article, its createdAt and a fresh updatedAt", async () => {
      const owner = await seedUser("o@example.com");
      const id = seedTimeline(owner.id, "Daily");
      const untouched = seedTimeline(owner.id, "Weekly", 1);
      // Its feed is not in the timeline, which is allowed on purpose.
      const articleId = seedArticle(owner.id);

      const startedAt = Math.floor(Date.now() / 1000) * 1000;
      const response = await patch(id, { articleId }, owner.token);
      expect(response.status).toBe(200);
      const position = await response.json();
      expect(position).toEqual({
        articleId,
        articleCreatedAt: "2026-08-10T12:05:00.000Z",
        updatedAt: expect.any(String),
      });
      expect(Date.parse(position.updatedAt)).toBeGreaterThanOrEqual(startedAt);

      expect(await list(owner.token)).toMatchObject([
        { id, position },
        { id: untouched, position: null },
      ]);
    });

    it("a second PATCH overwrites the position (last write wins)", async () => {
      const owner = await seedUser("o@example.com");
      const id = seedTimeline(owner.id, "Daily");
      const first = seedArticle(owner.id);
      const second = seedArticle(owner.id);

      await patch(id, { articleId: second }, owner.token);
      await patch(id, { articleId: first }, owner.token);

      expect((await list(owner.token))[0].position.articleId).toBe(first);
    });

    it("keeps the whole position when its article is deleted", async () => {
      const owner = await seedUser("o@example.com");
      const id = seedTimeline(owner.id, "Daily");
      const articleId = seedArticle(owner.id);
      const position = await (await patch(id, { articleId }, owner.token)).json();

      client.writeTransaction((tx) => {
        tx.delete(schema.articles).where(eq(schema.articles.id, articleId)).run();
      });

      expect((await list(owner.token))[0].position).toEqual(position);
    });

    it("publishes timelinePosition, and no readingPosition, to the caller", async () => {
      const owner = await seedUser("o@example.com");
      const id = seedTimeline(owner.id, "Daily");
      const articleId = seedArticle(owner.id);

      const received: unknown[] = [];
      const unsubscribe = subscribeUserEvents(owner.id, (event) => received.push(event));
      const position = await (await patch(id, { articleId }, owner.token)).json();
      unsubscribe();

      expect(received).toEqual([
        {
          type: "timelinePosition",
          payload: {
            timelineId: id,
            articleId,
            articleCreatedAt: "2026-08-10T12:05:00.000Z",
            updatedAt: position.updatedAt,
          },
        },
      ]);
    });

    it("404s for a timeline or article that is missing or not the caller's, changing nothing", async () => {
      const owner = await seedUser("o@example.com");
      const other = await seedUser("o2@example.com");
      const mine = seedTimeline(owner.id, "Mine");
      const theirs = seedTimeline(other.id, "Theirs");
      const myArticle = seedArticle(owner.id);
      const theirArticle = seedArticle(other.id);

      const received: unknown[] = [];
      const unsubscribers = [owner, other].map((user) =>
        subscribeUserEvents(user.id, (event) => received.push(event)),
      );
      for (const [timelineId, articleId] of [
        [theirs, myArticle],
        [999999, myArticle],
        ["abc", myArticle],
        [mine, theirArticle],
        [mine, 999999],
      ]) {
        await expectError(await patch(timelineId, { articleId }, owner.token), 404, "not_found");
      }
      unsubscribers.forEach((unsubscribe) => unsubscribe());

      expect(received).toEqual([]);
      expect((await list(owner.token))[0].position).toBeNull();
      expect((await list(other.token))[0].position).toBeNull();
    });

    it("400s on a missing or malformed articleId", async () => {
      const owner = await seedUser("o@example.com");
      const id = seedTimeline(owner.id, "Daily");

      for (const body of [{}, { articleId: "1" }, { articleId: 1.5 }, null]) {
        await expectError(await patch(id, body, owner.token), 400, "invalid_body");
      }
    });
  });
});
