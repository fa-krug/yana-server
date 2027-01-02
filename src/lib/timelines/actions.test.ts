import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { signInCookie } from "@/lib/auth/test-support";
import { applyMigrationsAt } from "@/lib/db/test-support";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const { requestHeaders, cookieJar } = vi.hoisted(() => ({
  requestHeaders: { current: new Headers() },
  cookieJar: new Map<string, string>(),
}));

vi.mock("next/headers", async () =>
  (await import("@/test/next-headers")).nextHeadersStub(requestHeaders, cookieJar),
);

const PASSWORD = "correct horse battery staple";

describe("the timelines queries and actions", () => {
  let dbPath: string;
  let actions: typeof import("./actions");
  let queries: typeof import("./queries");
  let auth: typeof import("@/lib/auth/server").auth;
  let createUserWithPassword: typeof import("@/lib/auth/server").createUserWithPassword;
  let client: typeof import("@/lib/db/client");
  let schema: typeof import("@/lib/db/schema");
  let userId: string;
  let news: number;
  let tech: number;

  async function signInAsNewUser(email: string): Promise<string> {
    const user = await createUserWithPassword({ email, password: PASSWORD, role: "user" });
    const cookie = await signInCookie(auth, { email, password: PASSWORD });
    requestHeaders.current = new Headers({ cookie });
    cookieJar.clear();
    return user.id;
  }

  function seedTag(name: string, owner = userId): number {
    return client.writeTransaction(
      (tx) =>
        tx
          .insert(schema.tags)
          .values({ name, userId: owner })
          .returning({ id: schema.tags.id })
          .get().id,
    );
  }

  async function create(name: string, tagIds = [news]): Promise<number> {
    const result = await actions.createTimeline({ name, tagIds });
    expect(result).toEqual({ ok: true, id: expect.any(Number) });
    return result.id!;
  }

  async function listedNames(): Promise<string[]> {
    return (await queries.listTimelines()).map((row) => row.name);
  }

  function row(id: number) {
    return client.getDb().select().from(schema.timelines).where(eq(schema.timelines.id, id)).get()!;
  }

  beforeEach(async () => {
    vi.resetModules();
    requestHeaders.current = new Headers();
    cookieJar.clear();

    const stamp = `${process.pid}-${Math.random().toString(36).slice(2)}`;
    dbPath = path.join(os.tmpdir(), `yana-timelines-${stamp}.db`);
    applyMigrationsAt(dbPath);
    process.env.DATABASE_PATH = dbPath;
    process.env.BETTER_AUTH_SECRET = "test-secret-not-used-outside-this-file-0123456789";

    ({ auth, createUserWithPassword } = await import("@/lib/auth/server"));
    actions = await import("./actions");
    queries = await import("./queries");
    client = await import("@/lib/db/client");
    schema = await import("@/lib/db/schema");

    userId = await signInAsNewUser("user@example.com");
    news = seedTag("News");
    tech = seedTag("Tech");
  });

  afterEach(() => {
    delete process.env.DATABASE_PATH;
    delete process.env.BETTER_AUTH_SECRET;
    const connection = (client.getDb() as unknown as { $client: Database.Database }).$client;
    if (connection.open) connection.close();
    for (const suffix of ["", "-shm", "-wal"]) {
      fs.rmSync(`${dbPath}${suffix}`, { force: true });
    }
  });

  describe("createTimeline", () => {
    it("stores the trimmed name and the tags, ignoring repeats", async () => {
      const id = await create("  Daily ", [tech, news, tech]);
      expect(await queries.getTimeline(id)).toEqual({ id, name: "Daily", tagIds: [news, tech] });
    });

    it("appends at the end, also after an earlier one was deleted", async () => {
      const first = await create("First");
      await create("Second");
      await actions.deleteTimelines([first]);
      await create("Third");
      expect(await listedNames()).toEqual(["Second", "Third"]);
    });

    it("requires at least one tag", async () => {
      expect(await actions.createTimeline({ name: "Daily", tagIds: [] })).toEqual({
        ok: false,
        errorKey: "tagRequired",
      });
    });

    it("rejects an empty name and a malformed tag list", async () => {
      for (const input of [
        { name: "  ", tagIds: [news] },
        { name: "Daily" },
        { name: "Daily", tagIds: ["1"] },
        null,
      ]) {
        expect(await actions.createTimeline(input)).toEqual({ ok: false, errorKey: "saveFailed" });
      }
    });

    it("rejects a tag that is missing or another user's, and creates nothing", async () => {
      const foreign = seedTag(
        "Theirs",
        (await createUserWithPassword({ email: "other@example.com", password: PASSWORD })).id,
      );
      for (const tagId of [foreign, 999999]) {
        expect(await actions.createTimeline({ name: "Daily", tagIds: [news, tagId] })).toEqual({
          ok: false,
          errorKey: "tagNotFound",
        });
      }
      expect(await listedNames()).toEqual([]);
    });

    it("rejects a name the user already has, whatever its case", async () => {
      await create("Daily");
      expect(await actions.createTimeline({ name: " dAILY ", tagIds: [news] })).toEqual({
        ok: false,
        errorKey: "nameTaken",
      });
    });

    it("allows another user the same name, with their own order", async () => {
      await create("Daily");
      await create("Weekly");
      const otherId = await signInAsNewUser("other@example.com");
      const id = await create("Daily", [seedTag("News", otherId)]);
      expect(row(id).sortOrder).toBe(0);
    });
  });

  describe("listTimelines", () => {
    it("carries each timeline's tags, and none once its last tag is deleted", async () => {
      const both = await create("Both", [tech, news]);
      const techOnly = await create("Tech only", [tech]);
      const tag = (id: number, name: string) => ({ id, name, color: "red" });

      expect(await queries.listTimelines()).toEqual([
        { id: both, name: "Both", tags: [tag(news, "News"), tag(tech, "Tech")] },
        { id: techOnly, name: "Tech only", tags: [tag(tech, "Tech")] },
      ]);

      await (await import("@/lib/tags/actions")).deleteTags([tech]);

      expect(await queries.listTimelines()).toEqual([
        { id: both, name: "Both", tags: [tag(news, "News")] },
        { id: techOnly, name: "Tech only", tags: [] },
      ]);
    });
  });

  describe("updateTimeline", () => {
    it("replaces the name and the tags, and leaves the position and the order alone", async () => {
      await create("First");
      const id = await create("Daily", [news]);
      const position = {
        positionArticleId: 5,
        positionArticleCreatedAt: new Date("2026-08-10T12:05:00Z"),
        positionUpdatedAt: new Date("2026-08-15T09:30:00Z"),
      };
      client.writeTransaction((tx) => {
        tx.update(schema.timelines).set(position).where(eq(schema.timelines.id, id)).run();
      });

      expect(await actions.updateTimeline(id, { name: "Evening", tagIds: [tech] })).toEqual({
        ok: true,
      });
      expect(await queries.getTimeline(id)).toEqual({ id, name: "Evening", tagIds: [tech] });
      expect(row(id)).toMatchObject({ ...position, sortOrder: 1 });
    });

    it("accepts the timeline's own name in another case, but not another timeline's", async () => {
      const id = await create("Daily");
      await create("Weekly");
      expect((await actions.updateTimeline(id, { name: "DAILY", tagIds: [news] })).ok).toBe(true);
      expect(await actions.updateTimeline(id, { name: "weekly", tagIds: [news] })).toEqual({
        ok: false,
        errorKey: "nameTaken",
      });
    });

    it("rejects no tags and unknown tags, keeping what was stored", async () => {
      const id = await create("Daily");
      expect(await actions.updateTimeline(id, { name: "New", tagIds: [] })).toEqual({
        ok: false,
        errorKey: "tagRequired",
      });
      expect(await actions.updateTimeline(id, { name: "New", tagIds: [999999] })).toEqual({
        ok: false,
        errorKey: "tagNotFound",
      });
      expect(await queries.getTimeline(id)).toEqual({ id, name: "Daily", tagIds: [news] });
    });
  });

  it("does not let one user see, change, delete or reorder another's timeline", async () => {
    const id = await create("Mine");
    const ownerHeaders = requestHeaders.current;
    const otherId = await signInAsNewUser("other@example.com");
    const theirTag = seedTag("Theirs", otherId);

    expect(await queries.getTimeline(id)).toBeNull();
    expect(await queries.listTimelines()).toEqual([]);
    expect(await actions.updateTimeline(id, { name: "Taken", tagIds: [theirTag] })).toEqual({
      ok: false,
      errorKey: "notFound",
    });
    expect(await actions.deleteTimelines([id])).toEqual({ ok: true, deleted: 0 });
    expect((await actions.reorderTimelines([id])).ok).toBe(false);

    requestHeaders.current = ownerHeaders;
    cookieJar.clear();
    expect(await queries.getTimeline(id)).toEqual({ id, name: "Mine", tagIds: [news] });
  });

  it("deleteTimelines removes the timelines and keeps their tags", async () => {
    const id = await create("Daily");
    expect(await actions.deleteTimelines([id])).toEqual({ ok: true, deleted: 1 });
    expect(await queries.listTimelines()).toEqual([]);
    expect(client.getDb().select().from(schema.timelineTags).all()).toEqual([]);
    expect(client.getDb().select().from(schema.tags).all()).toHaveLength(2);
  });

  describe("reorderTimelines", () => {
    it("stores the given order", async () => {
      const [a, b, c] = [await create("A"), await create("B"), await create("C")];
      expect(await actions.reorderTimelines([c, a, b])).toEqual({ ok: true });
      expect(await listedNames()).toEqual(["C", "A", "B"]);
    });

    it("rejects a list that is not exactly the user's timelines, changing nothing", async () => {
      const [a, b] = [await create("A"), await create("B")];
      for (const ids of [[b], [b, b], [b, a, 999999], [b, 999999], []]) {
        expect(await actions.reorderTimelines(ids)).toEqual({
          ok: false,
          errorKey: "orderOutdated",
        });
      }
      expect(await listedNames()).toEqual(["A", "B"]);
    });
  });
});
