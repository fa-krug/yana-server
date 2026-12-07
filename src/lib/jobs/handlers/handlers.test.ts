import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import Database from "better-sqlite3";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyMigrationsAt } from "../../db/test-support";

vi.mock("@/lib/aggregators/factory", () => ({
  createAggregator: vi.fn(),
}));

vi.mock("@/lib/feeds/logo", () => ({
  discoverLogo: vi.fn(),
  storeLogo: vi.fn(),
  fetchIconBytes: vi.fn(),
}));

describe("src/lib/jobs/handlers", () => {
  let dbPath: string;
  let mediaPath: string;
  let client: typeof import("../../db/client");
  let schema: typeof import("../../db/schema");
  let queue: typeof import("../queue");
  let handlers: typeof import("./index");
  let store: typeof import("../../aggregators/images/store");
  let retention: typeof import("./retention");

  beforeEach(async () => {
    vi.resetModules();
    const stamp = `${process.pid}-${Math.random().toString(36).slice(2)}`;
    dbPath = path.join(os.tmpdir(), `yana-handlers-${stamp}.db`);
    // The retention job's image sweep (see "retention: image sweep" below)
    // reads/writes real files -- point it at a scratch directory rather than
    // this repo's own `./media`, which is `mediaRoot()`'s fallback when
    // MEDIA_PATH is unset.
    mediaPath = fs.mkdtempSync(path.join(os.tmpdir(), `yana-handlers-media-${stamp}-`));
    process.env.DATABASE_PATH = dbPath;
    process.env.MEDIA_PATH = mediaPath;
    applyMigrationsAt(dbPath);

    // Re-registered every test (not a top-level `vi.mock`): `vi.resetModules()`
    // clears the *module* registry but not the *mocks* registry, so a
    // `vi.mock` factory that calls `importOriginal()` would resolve once for
    // the whole file and freeze its `actual` queue functions to this test's
    // `../db/client` singleton -- which `afterEach` then closes, breaking
    // every later test's `writeTransaction` calls with "connection is not
    // open". Re-registering with `vi.doMock` here, after `resetModules()` and
    // before the imports below, makes `importOriginal()` resolve fresh each
    // test, against the fresh `../db/client` created for *this* `dbPath`.
    vi.doMock("../queue", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../queue")>();
      return { ...actual, isCancelRequested: vi.fn(() => false) };
    });

    client = await import("../../db/client");
    schema = await import("../../db/schema");
    queue = await import("../queue");
    handlers = await import("./index");
    store = await import("../../aggregators/images/store");
    retention = await import("./retention");
  });

  afterEach(() => {
    vi.clearAllMocks();
    delete process.env.DATABASE_PATH;
    delete process.env.MEDIA_PATH;
    const connection = (client.getDb() as unknown as { $client: Database.Database }).$client;
    if (connection.open) connection.close();
    for (const suffix of ["", "-shm", "-wal"]) {
      fs.rmSync(`${dbPath}${suffix}`, { force: true });
    }
    fs.rmSync(mediaPath, { recursive: true, force: true });
  });

  /** Builds a real `jobs` row (via the queue) so `appendLogLine`'s FK holds. */
  function makeJob(kind: string, payload: Record<string, unknown> = {}) {
    const id = queue.enqueue(kind, payload);
    return queue.getJob(id)!;
  }

  function logLines(jobId: number): string[] {
    return queue.listJobLogs(jobId).map((l) => l.line);
  }

  function seedUser(id: string, email: string): void {
    let user = client.getDb().select().from(schema.users).where(eq(schema.users.id, id)).get();
    if (!user) {
      client.writeTransaction((db) => {
        db.insert(schema.users).values({ id, email }).run();
      });
      user = client.getDb().select().from(schema.users).where(eq(schema.users.id, id)).get();
    }
  }

  describe("retention", () => {
    it("deletes unstarred articles older than articleRetentionDays by createdAt, excluding starred articles", async () => {
      let feedId = 0;
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }

        db.insert(schema.userSettings)
          .values({
            userId: user!.id,
            articleRetentionDays: 60,
          })
          .run();

        const feed = db
          .insert(schema.feeds)
          .values({
            name: "Test Feed",
            userId: user!.id,
          })
          .returning({ id: schema.feeds.id })
          .get();

        feedId = feed.id;

        // Insert article A: published 2 years ago (old date), but imported today (new createdAt)
        // Must SURVIVE retention.
        db.insert(schema.articles)
          .values({
            name: "Old Publish Date",
            identifier: "a1",
            feedId,
            date: new Date("2024-01-01"),
            starred: false,
          })
          .run();

        // Insert article B: old createdAt (> 60 days ago), unstarred -> Must be DELETED
        const b = db
          .insert(schema.articles)
          .values({
            name: "Old Imported Date",
            identifier: "a2",
            feedId,
            date: new Date("2024-01-01"),
            starred: false,
          })
          .returning({ id: schema.articles.id })
          .get();

        const eightyDaysAgo = Math.floor((Date.now() - 80 * 24 * 3, 600_000) / 1000);
        db.run(sql`UPDATE articles SET created_at = ${eightyDaysAgo} WHERE id = ${b.id}`);

        // Insert article C: old createdAt (> 60 days ago), STARRED -> Must SURVIVE
        const c = db
          .insert(schema.articles)
          .values({
            name: "Old Starred Article",
            identifier: "a3",
            feedId,
            date: new Date("2024-01-01"),
            starred: true,
          })
          .returning({ id: schema.articles.id })
          .get();

        db.run(sql`UPDATE articles SET created_at = ${eightyDaysAgo} WHERE id = ${c.id}`);
      });

      const retentionHandler = handlers.getHandler("retention");
      expect(retentionHandler).toBeDefined();

      const job = makeJob("retention");

      await retentionHandler!(job);

      const remainingArticles = client.getDb().select().from(schema.articles).all();
      expect(remainingArticles.length).toBe(2);

      const identifiers = remainingArticles.map((a) => a.identifier);
      expect(identifiers).toContain("a1"); // Saved by new createdAt
      expect(identifiers).toContain("a3"); // Saved by starred
      expect(identifiers).not.toContain("a2"); // Deleted by retention
    });

    it("writes a tombstone for every article it deletes", async () => {
      let userId = "";
      let oldArticleId = 0;
      let freshArticleId = 0;

      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }
        userId = user!.id;

        db.insert(schema.userSettings).values({ userId, articleRetentionDays: 60 }).run();

        const feed = db
          .insert(schema.feeds)
          .values({ name: "Test Feed", userId })
          .returning({ id: schema.feeds.id })
          .get();

        // Old, unstarred -> must be deleted and tombstoned.
        const old = db
          .insert(schema.articles)
          .values({
            name: "Old Imported Date",
            identifier: "old-1",
            feedId: feed.id,
            date: new Date("2024-01-01"),
            starred: false,
          })
          .returning({ id: schema.articles.id })
          .get();
        oldArticleId = old.id;

        const eightyDaysAgo = Math.floor((Date.now() - 80 * 24 * 60 * 60_000) / 1000);
        db.run(sql`UPDATE articles SET created_at = ${eightyDaysAgo} WHERE id = ${old.id}`);

        // Fresh -> must survive, so it must not produce a tombstone.
        const fresh = db
          .insert(schema.articles)
          .values({
            name: "Fresh Article",
            identifier: "fresh-1",
            feedId: feed.id,
            date: new Date(),
            starred: false,
          })
          .returning({ id: schema.articles.id })
          .get();
        freshArticleId = fresh.id;
      });

      const retentionHandler = handlers.getHandler("retention");
      expect(retentionHandler).toBeDefined();

      const job = makeJob("retention");

      await retentionHandler!(job);

      const tombstones = client.getDb().select().from(schema.articleTombstones).all();
      expect(tombstones).toHaveLength(1);
      expect(tombstones[0].articleId).toBe(oldArticleId);
      expect(tombstones[0].userId).toBe(userId);

      const remaining = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, oldArticleId))
        .all();
      expect(remaining).toHaveLength(0);

      const survivor = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, freshArticleId))
        .all();
      expect(survivor).toHaveLength(1);

      const lines = logLines(job.id);
      expect(lines).toContain(`user ${userId}: removed 1 expired articles`);
    });

    it("prunes tombstones older than the retention window but keeps recent ones", async () => {
      let userId = "";

      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }
        userId = user!.id;

        db.insert(schema.userSettings).values({ userId, articleRetentionDays: 60 }).run();

        // A stale tombstone, well past the 90-day tombstone-retention window.
        const stale = db
          .insert(schema.articleTombstones)
          .values({ articleId: 999, userId })
          .returning({ id: schema.articleTombstones.id })
          .get();
        const staleDeletedAt = Math.floor((Date.now() - 999 * 24 * 60 * 60_000) / 1000);
        db.run(
          sql`UPDATE article_tombstones SET deleted_at = ${staleDeletedAt} WHERE id = ${stale.id}`,
        );

        // A recent tombstone, well within the window.
        db.insert(schema.articleTombstones).values({ articleId: 1000, userId }).run();
      });

      const retentionHandler = handlers.getHandler("retention");
      expect(retentionHandler).toBeDefined();

      const job = makeJob("retention");

      await retentionHandler!(job);

      const remaining = client.getDb().select().from(schema.articleTombstones).all();
      const remainingArticleIds = remaining.map((t) => t.articleId);
      expect(remainingArticleIds).not.toContain(999);
      expect(remainingArticleIds).toContain(1000);

      // Nothing to remove per-user (no feeds for this user), but pruning
      // always logs its own line, deleted count included.
      const lines = logLines(job.id);
      expect(lines).toContain("pruned 1 expired tombstones");
      expect(lines.some((l) => l.startsWith("user "))).toBe(false);
    });

    it("logs a per-user removal line only for the user with expired articles", async () => {
      seedUser("retention-user-a", "retention-a@example.com");
      seedUser("retention-user-b", "retention-b@example.com");

      let feedAId = 0;
      let feedBId = 0;

      client.writeTransaction((db) => {
        db.insert(schema.userSettings)
          .values({ userId: "retention-user-a", articleRetentionDays: 60 })
          .run();
        db.insert(schema.userSettings)
          .values({ userId: "retention-user-b", articleRetentionDays: 60 })
          .run();

        const feedA = db
          .insert(schema.feeds)
          .values({ name: "Feed A", userId: "retention-user-a" })
          .returning({ id: schema.feeds.id })
          .get();
        feedAId = feedA.id;

        const feedB = db
          .insert(schema.feeds)
          .values({ name: "Feed B", userId: "retention-user-b" })
          .returning({ id: schema.feeds.id })
          .get();
        feedBId = feedB.id;

        // User A: one expired, unstarred article -> gets removed.
        const old = db
          .insert(schema.articles)
          .values({
            name: "Old",
            identifier: "old-a",
            feedId: feedAId,
            date: new Date("2024-01-01"),
            starred: false,
          })
          .returning({ id: schema.articles.id })
          .get();
        const eightyDaysAgo = Math.floor((Date.now() - 80 * 24 * 60 * 60_000) / 1000);
        db.run(sql`UPDATE articles SET created_at = ${eightyDaysAgo} WHERE id = ${old.id}`);

        // User B: a fresh article -> nothing expires, no removal line for B.
        db.insert(schema.articles)
          .values({ name: "Fresh", identifier: "fresh-b", feedId: feedBId, date: new Date() })
          .run();
      });

      const retentionHandler = handlers.getHandler("retention");
      const job = makeJob("retention");

      await retentionHandler!(job);

      const lines = logLines(job.id);
      expect(lines).toContain("user retention-user-a: removed 1 expired articles");
      expect(lines.some((l) => l.startsWith("user retention-user-b:"))).toBe(false);
      expect(lines.some((l) => /^pruned \d+ expired tombstones$/.test(l))).toBe(true);
    });

    it("sweeps images the article deletions above it just orphaned, keeping ones still referenced", async () => {
      seedUser("sweep-user", "sweep-user@example.com");

      let feedId = 0;
      client.writeTransaction((db) => {
        db.insert(schema.userSettings)
          .values({ userId: "sweep-user", articleRetentionDays: 60 })
          .run();

        const feed = db
          .insert(schema.feeds)
          .values({ name: "Sweep Feed", userId: "sweep-user" })
          .returning({ id: schema.feeds.id })
          .get();
        feedId = feed.id;

        // Survives retention (fresh) -> its image stays referenced.
        db.insert(schema.articles)
          .values({ name: "Fresh", identifier: "fresh-1", feedId, date: new Date() })
          .run();

        // Expired, unstarred -> deleted by retention, taking its only
        // reference to the second image with it.
        const old = db
          .insert(schema.articles)
          .values({
            name: "Old",
            identifier: "old-1",
            feedId,
            date: new Date("2024-01-01"),
            starred: false,
          })
          .returning({ id: schema.articles.id })
          .get();
        const eightyDaysAgo = Math.floor((Date.now() - 80 * 24 * 60 * 60_000) / 1000);
        db.run(sql`UPDATE articles SET created_at = ${eightyDaysAgo} WHERE id = ${old.id}`);

        const freshArticle = db
          .select()
          .from(schema.articles)
          .where(eq(schema.articles.identifier, "fresh-1"))
          .get()!;

        db.insert(schema.articleBlocks)
          .values({ articleId: freshArticle.id, position: 0, kind: "image" })
          .run();
      });

      // Store the two images for real, then wire the "kept" one's ref onto
      // the fresh article's block, and leave the "orphan" one referenced by
      // nothing at all -- as if it belonged only to the article deleted above.
      const keptHash = await store.storeImageBytes(Buffer.from("kept-bytes"), "image/png", {
        compress: false,
      });
      const orphanHash = await store.storeImageBytes(Buffer.from("orphan-bytes"), "image/png", {
        compress: false,
      });
      expect(keptHash).not.toBeNull();
      expect(orphanHash).not.toBeNull();

      client.writeTransaction((db) => {
        db.update(schema.articleBlocks)
          .set({ imageRef: store.buildImageRef(keptHash!) })
          .where(eq(schema.articleBlocks.kind, "image"))
          .run();

        // Push the orphan's row past the sweep's grace window (see
        // SWEEP_GRACE_PERIOD_MS in store.ts) so this test still exercises a
        // real sweep rather than one skipping every row as "too fresh".
        db.update(schema.articleImages)
          .set({ createdAt: new Date(Date.now() - store.SWEEP_GRACE_PERIOD_MS - 60_000) })
          .where(eq(schema.articleImages.contentHash, orphanHash!))
          .run();
      });

      const keptFile = client
        .getDb()
        .select()
        .from(schema.articleImages)
        .where(eq(schema.articleImages.contentHash, keptHash!))
        .get()!.file;
      const orphanFile = client
        .getDb()
        .select()
        .from(schema.articleImages)
        .where(eq(schema.articleImages.contentHash, orphanHash!))
        .get()!.file;
      const keptPath = path.join(mediaPath, keptFile);
      const orphanPath = path.join(mediaPath, orphanFile);
      expect(fs.existsSync(keptPath)).toBe(true);
      expect(fs.existsSync(orphanPath)).toBe(true);

      const beforeCount = client.getDb().select().from(schema.articleImages).all().length;
      expect(beforeCount).toBe(2);

      const retentionHandler = handlers.getHandler("retention");
      const job = makeJob("retention");

      await retentionHandler!(job);

      const afterRows = client.getDb().select().from(schema.articleImages).all();
      expect(afterRows.length).toBe(1);
      expect(afterRows[0].contentHash).toBe(keptHash);

      expect(fs.existsSync(keptPath)).toBe(true);
      expect(fs.existsSync(orphanPath)).toBe(false);

      const lines = logLines(job.id);
      expect(lines).toContain("swept 1 unreferenced images");
    });
  });

  describe("retention cancellation", () => {
    it("stops processing further users once cancellation is requested", async () => {
      let userAId = "";
      let userBId = "";
      client.writeTransaction((db) => {
        const a = db
          .insert(schema.users)
          .values({ id: "user-a", email: "a@example.com" })
          .returning({ id: schema.users.id })
          .get();
        const b = db
          .insert(schema.users)
          .values({ id: "user-b", email: "b@example.com" })
          .returning({ id: schema.users.id })
          .get();
        userAId = a.id;
        userBId = b.id;

        db.insert(schema.userSettings).values({ userId: userAId, articleRetentionDays: 60 }).run();
        db.insert(schema.userSettings).values({ userId: userBId, articleRetentionDays: 60 }).run();

        const feedA = db
          .insert(schema.feeds)
          .values({ name: "Feed A", userId: userAId })
          .returning({ id: schema.feeds.id })
          .get();
        const feedB = db
          .insert(schema.feeds)
          .values({ name: "Feed B", userId: userBId })
          .returning({ id: schema.feeds.id })
          .get();

        const eightyDaysAgo = Math.floor((Date.now() - 80 * 24 * 3_600_000) / 1000);

        const a1 = db
          .insert(schema.articles)
          .values({
            name: "Old A",
            identifier: "a1",
            feedId: feedA.id,
            date: new Date("2024-01-01"),
            starred: false,
          })
          .returning({ id: schema.articles.id })
          .get();
        db.run(sql`UPDATE articles SET created_at = ${eightyDaysAgo} WHERE id = ${a1.id}`);

        const b1 = db
          .insert(schema.articles)
          .values({
            name: "Old B",
            identifier: "b1",
            feedId: feedB.id,
            date: new Date("2024-01-01"),
            starred: false,
          })
          .returning({ id: schema.articles.id })
          .get();
        db.run(sql`UPDATE articles SET created_at = ${eightyDaysAgo} WHERE id = ${b1.id}`);
      });

      vi.mocked(queue.isCancelRequested).mockReturnValueOnce(false).mockReturnValueOnce(true);

      const retentionHandler = handlers.getHandler("retention");
      const job = makeJob("retention");

      const { JobCancelledError } = await import("../errors");
      await expect(retentionHandler!(job)).rejects.toThrow(JobCancelledError);

      const remaining = client.getDb().select().from(schema.articles).all();
      const identifiers = remaining.map((a) => a.identifier);
      expect(identifiers).not.toContain("a1"); // user A's retention already ran
      expect(identifiers).toContain("b1"); // user B never reached
    });
  });

  describe("retention: job history", () => {
    const DAY_MS = 24 * 60 * 60_000;

    /** `days` days ago, to the second (the column's own resolution). */
    function daysAgo(days: number): Date {
      return new Date(Math.floor((Date.now() - days * DAY_MS) / 1000) * 1000);
    }

    /** Inserts a job row directly, so its status and timestamps can be anything. */
    function seedJob(
      status: (typeof schema.JOB_STATUSES)[number],
      options: {
        finishedAt?: Date | null;
        createdAt?: Date;
        runId?: number;
        logLines?: number;
      } = {},
    ): number {
      return client.writeTransaction((db) => {
        const { id } = db
          .insert(schema.jobs)
          .values({
            kind: "aggregate",
            status,
            finishedAt: options.finishedAt ?? null,
            createdAt: options.createdAt ?? new Date(),
            runId: options.runId ?? null,
          })
          .returning({ id: schema.jobs.id })
          .get();
        for (let i = 0; i < (options.logLines ?? 0); i++) {
          db.insert(schema.jobLogs)
            .values({ jobId: id, stream: "stdout", line: `line ${i}` })
            .run();
        }
        return id;
      });
    }

    /** `n` old completed jobs with one log line each, inserted in chunks. */
    function seedOldCompletedJobs(n: number): void {
      const finishedAt = daysAgo(30);
      client.writeTransaction((db) => {
        for (let start = 0; start < n; start += 500) {
          const size = Math.min(500, n - start);
          const ids = db
            .insert(schema.jobs)
            .values(
              Array.from({ length: size }, () => ({
                kind: "aggregate",
                status: "completed" as const,
                finishedAt,
              })),
            )
            .returning({ id: schema.jobs.id })
            .all();
          db.insert(schema.jobLogs)
            .values(ids.map(({ id }) => ({ jobId: id, stream: "stdout", line: "done" })))
            .run();
        }
      });
    }

    function jobIds(): number[] {
      return client
        .getDb()
        .select({ id: schema.jobs.id })
        .from(schema.jobs)
        .all()
        .map((row) => row.id);
    }

    function logCount(jobId?: number): number {
      const rows = client.getDb().select().from(schema.jobLogs).all();
      return jobId === undefined ? rows.length : rows.filter((r) => r.jobId === jobId).length;
    }

    it("splits every job status into exactly one of the terminal and non-terminal lists", () => {
      expect([...queue.NON_TERMINAL_JOB_STATUSES, ...queue.TERMINAL_JOB_STATUSES].sort()).toEqual(
        [...schema.JOB_STATUSES].sort(),
      );
    });

    it("prunes old terminal jobs with their log lines and keeps recent or unfinished ones", async () => {
      const oldCompleted = seedJob("completed", { finishedAt: daysAgo(8), logLines: 3 });
      const oldFailed = seedJob("failed", { finishedAt: daysAgo(30), logLines: 2 });
      const oldCancelled = seedJob("cancelled", { finishedAt: daysAgo(8) });
      // A terminal row with no finishedAt falls back to createdAt.
      const oldNoFinish = seedJob("completed", { createdAt: daysAgo(30), logLines: 1 });

      const recentCompleted = seedJob("completed", { finishedAt: daysAgo(6), logLines: 1 });
      // Created long ago but only just finished (a long backoff): kept.
      const recentlyFinished = seedJob("failed", {
        createdAt: daysAgo(30),
        finishedAt: daysAgo(1),
      });
      const oldPending = seedJob("pending", { createdAt: daysAgo(30) });
      const oldRunning = seedJob("running", { createdAt: daysAgo(30), logLines: 1 });
      const oldCancelling = seedJob("cancelling", { createdAt: daysAgo(30) });

      const job = makeJob("retention");
      await handlers.getHandler("retention")!(job);

      const remaining = jobIds();
      for (const id of [oldCompleted, oldFailed, oldCancelled, oldNoFinish]) {
        expect(remaining).not.toContain(id);
        expect(logCount(id)).toBe(0);
      }
      for (const id of [
        recentCompleted,
        recentlyFinished,
        oldPending,
        oldRunning,
        oldCancelling,
        job.id,
      ]) {
        expect(remaining).toContain(id);
      }
      expect(logCount(recentCompleted)).toBe(1);
      expect(logCount(oldRunning)).toBe(1);

      expect(logLines(job.id)).toContain("pruned 4 finished jobs (6 log lines) and 0 runs");
    });

    it("prunes across more than one batch", async () => {
      const total = retention.JOB_PRUNE_BATCH_SIZE * 2 + 5;
      seedOldCompletedJobs(total);

      const job = makeJob("retention");
      await handlers.getHandler("retention")!(job);

      expect(jobIds()).toEqual([job.id]);
      expect(logCount()).toBe(logCount(job.id));
      expect(logLines(job.id)).toContain(
        `pruned ${total} finished jobs (${total} log lines) and 0 runs`,
      );
    });

    it("stops between batches once cancellation is requested", async () => {
      const total = retention.JOB_PRUNE_BATCH_SIZE * 2 + 5;
      seedOldCompletedJobs(total);

      // No userSettings rows, so the per-user loop never asks: the first call
      // is before the first prune batch, the second before the next one.
      vi.mocked(queue.isCancelRequested).mockReturnValueOnce(false).mockReturnValueOnce(true);

      const job = makeJob("retention");
      const { JobCancelledError } = await import("../errors");
      await expect(handlers.getHandler("retention")!(job)).rejects.toThrow(JobCancelledError);

      // Exactly one batch went, and it took its log lines with it.
      const left = total - retention.JOB_PRUNE_BATCH_SIZE;
      expect(jobIds().filter((id) => id !== job.id)).toHaveLength(left);
      expect(logCount() - logCount(job.id)).toBe(left);
    });

    it("prunes old finished runs once none of their jobs remain", async () => {
      seedUser("runs-user", "runs-user@example.com");

      function seedRun(status: string, finishedAt: Date | null): number {
        return client.writeTransaction(
          (db) =>
            db
              .insert(schema.runs)
              .values({ userId: "runs-user", status, totalJobs: 1, finishedAt })
              .returning({ id: schema.runs.id })
              .get().id,
        );
      }

      // Its only job is old too, so both go.
      const oldRun = seedRun("completed", daysAgo(8));
      seedJob("completed", { finishedAt: daysAgo(8), runId: oldRun });
      const oldFailedRun = seedRun("failed", daysAgo(30));

      // Old, but a job that is kept still points at it.
      const referencedRun = seedRun("completed", daysAgo(8));
      const keptJob = seedJob("pending", { runId: referencedRun });

      const recentRun = seedRun("completed", daysAgo(1));
      const runningRun = seedRun("running", null);

      const job = makeJob("retention");
      await handlers.getHandler("retention")!(job);

      const remainingRuns = client
        .getDb()
        .select({ id: schema.runs.id })
        .from(schema.runs)
        .all()
        .map((row) => row.id);
      expect(remainingRuns).not.toContain(oldRun);
      expect(remainingRuns).not.toContain(oldFailedRun);
      expect(remainingRuns).toEqual(expect.arrayContaining([referencedRun, recentRun, runningRun]));
      expect(queue.getJob(keptJob)?.runId).toBe(referencedRun);

      expect(logLines(job.id)).toContain("pruned 1 finished jobs (0 log lines) and 2 runs");
    });
  });

  describe("aggregate", () => {
    /** One enabled feed, owned by a user this seeds if the database has none. */
    function seedAggregateFeed(): number {
      let feedId = 0;
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }
        const feed = db
          .insert(schema.feeds)
          .values({ name: "Active Feed", userId: user!.id, enabled: true })
          .returning({ id: schema.feeds.id })
          .get();
        feedId = feed.id;
      });
      return feedId;
    }

    it("logs and returns early when the payload has no feedId", async () => {
      const factory = await import("@/lib/aggregators/factory");

      const aggregateHandler = handlers.getHandler("aggregate");
      expect(aggregateHandler).toBeDefined();

      const job = makeJob("aggregate", {});

      await aggregateHandler!(job);

      expect(factory.createAggregator).not.toHaveBeenCalled();
      const lines = logLines(job.id);
      expect(lines).toEqual(["no feedId in payload, skipping"]);
    });

    it("logs and returns early for a feed that is disabled", async () => {
      let feedId = 0;
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }

        const feed = db
          .insert(schema.feeds)
          .values({ name: "Disabled Feed", userId: user!.id, enabled: false })
          .returning({ id: schema.feeds.id })
          .get();
        feedId = feed.id;
      });

      const factory = await import("@/lib/aggregators/factory");

      const aggregateHandler = handlers.getHandler("aggregate");
      expect(aggregateHandler).toBeDefined();

      const job = makeJob("aggregate", { feedId });

      await aggregateHandler!(job);

      expect(factory.createAggregator).not.toHaveBeenCalled();
      const lines = logLines(job.id);
      expect(lines).toEqual([`feed ${feedId} not found or disabled, skipping`]);
    });

    it("logs fetched and created counts for newly seen articles", async () => {
      let feedId = 0;
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }

        const feed = db
          .insert(schema.feeds)
          .values({ name: "Active Feed", userId: user!.id, enabled: true })
          .returning({ id: schema.feeds.id })
          .get();
        feedId = feed.id;
      });

      const rawArticles = [
        {
          name: "Article One",
          identifier: "art-1",
          raw_content: "<p>one</p>",
          content: "<p>one</p>",
          date: new Date(),
        },
        {
          name: "Article Two",
          identifier: "art-2",
          raw_content: "<p>two</p>",
          content: "<p>two</p>",
          date: new Date(),
        },
      ];

      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => rawArticles,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      const aggregateHandler = handlers.getHandler("aggregate");
      const job = makeJob("aggregate", { feedId });

      await aggregateHandler!(job);

      const inserted = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.feedId, feedId))
        .all();
      expect(inserted).toHaveLength(2);

      const lines = logLines(job.id);
      expect(lines).toContain('aggregating feed "Active Feed" (full_website)');
      expect(lines).toContain("fetched 2 articles");
      expect(lines).toContain("upserted articles: 2 created, 0 updated, 0 unchanged");
    });

    /**
     * Task 5 (2026-09-03 pipeline review 2): the `hasBodyContent()` guard
     * `website.ts`'s `enrichArticles()` already applies is hoisted here so it
     * covers every aggregator, not only the `FullWebsiteAggregator` family --
     * Reddit's own `buildPostContent()` failure used to slip a permanently
     * empty article past that gap (see the reddit aggregator's own tests for
     * that half of the fix). This exercises the hoisted guard directly against
     * the job handler, independent of which aggregator produced the raw
     * article.
     */
    /**
     * The duplicate-article fix. A publisher can serve one document under more
     * than one path -- Tagesschau listed an article as
     * `/ausland/italien-meloni-124.html` and, two hours later, as
     * `/ausland/europa/italien-meloni-124.html`, both answering 200, neither
     * redirecting, both declaring the same canonical -- and with the URL as the
     * only identity this handler stored it twice. These pin that the feed
     * item's own guid is what identifies an article now, and the several ways
     * that must NOT go wrong.
     */
    describe("article identity", () => {
      async function runAggregation(feedId: number, rawArticles: unknown[]) {
        const factory = await import("@/lib/aggregators/factory");
        vi.mocked(factory.createAggregator).mockReturnValue({
          aggregate: async () => rawArticles,
        } as unknown as ReturnType<typeof factory.createAggregator>);
        const job = makeJob("aggregate", { feedId });
        await handlers.getHandler("aggregate")!(job);
        return job;
      }

      const storedArticles = (feedId: number) =>
        client
          .getDb()
          .select()
          .from(schema.articles)
          .where(eq(schema.articles.feedId, feedId))
          .all();

      const entry = (identifier: string, externalId: string | undefined, body: string) => ({
        name: "Meloni stellt Regierungsrekord auf",
        identifier,
        externalId,
        raw_content: body,
        content: body,
        date: new Date("2026-09-04T05:10:01Z"),
      });

      it("matches an article by its guid after the publisher moves its URL", async () => {
        const feedId = seedAggregateFeed();
        const guid = "9b55f055-dc5d-4666-9f91-839cc4dc1da0";

        await runAggregation(feedId, [
          entry("https://www.tagesschau.de/ausland/italien-meloni-124.html", guid, "<p>first</p>"),
        ]);
        await runAggregation(feedId, [
          entry(
            "https://www.tagesschau.de/ausland/europa/italien-meloni-124.html",
            guid,
            "<p>revised</p>",
          ),
        ]);

        const stored = storedArticles(feedId);
        expect(stored).toHaveLength(1);
        // And it tracks the URL the feed lists it under now, which is what
        // reload.ts re-fetches and what the UI shows as the source link.
        expect(stored[0].identifier).toBe(
          "https://www.tagesschau.de/ausland/europa/italien-meloni-124.html",
        );
      });

      it("adopts the moved URL even when the content did not change", async () => {
        // The move lands in the contentHash skip branch, not the write below
        // it: the hash fingerprints the content and the URL is no part of it.
        // Left unhandled there, every later run would keep matching this row by
        // a URL the feed no longer lists.
        const feedId = seedAggregateFeed();
        const guid = "uuid-1";
        const body = "<p>unchanged prose</p>";

        await runAggregation(feedId, [entry("https://x.de/ausland/a-124.html", guid, body)]);
        const job = await runAggregation(feedId, [
          entry("https://x.de/ausland/europa/a-124.html", guid, body),
        ]);

        const stored = storedArticles(feedId);
        expect(stored).toHaveLength(1);
        expect(stored[0].identifier).toBe("https://x.de/ausland/europa/a-124.html");
        expect(logLines(job.id).join("\n")).toContain("moved to a new URL");
        expect(logLines(job.id)).toContain("upserted articles: 0 created, 0 updated, 1 unchanged");
      });

      it("adopts a row written before guids were stored, rather than duplicating it", async () => {
        // The migration hazard, and the reason the URL is still a fallback key:
        // every row predating `articles.external_id` has none, so a guid-only
        // lookup would miss each of them exactly once and re-insert it -- the
        // very bug, caused by the fix for it.
        const feedId = seedAggregateFeed();
        const url = "https://x.de/ausland/a-124.html";

        await runAggregation(feedId, [entry(url, undefined, "<p>body</p>")]);
        expect(storedArticles(feedId)[0].externalId).toBeNull();

        await runAggregation(feedId, [entry(url, "uuid-2", "<p>body changed</p>")]);

        const stored = storedArticles(feedId);
        expect(stored).toHaveLength(1);
        // Backfilled, so the set of rows with no identity only ever shrinks.
        expect(stored[0].externalId).toBe("uuid-2");
      });

      it("falls back to URL identity for a run that gives one guid to two links", async () => {
        // A constant or templated guid identifies nothing, and believing it
        // would merge two articles into one row -- which, unlike a duplicate,
        // destroys content with nothing left to repair it from.
        const feedId = seedAggregateFeed();
        const job = await runAggregation(feedId, [
          entry("https://x.de/a-100.html", "shared", "<p>a</p>"),
          entry("https://x.de/b-100.html", "shared", "<p>b</p>"),
        ]);

        expect(storedArticles(feedId)).toHaveLength(2);
        expect(logLines(job.id).join("\n")).toContain("identify nothing");
      });

      it("still collapses an entry the feed lists twice in one run", async () => {
        // Tagesschau ships 10 such pairs in 79 items -- identical guid and
        // identical link. One link per guid, so the run stays trusted.
        const feedId = seedAggregateFeed();
        const one = entry("https://x.de/a-100.html", "uuid-3", "<p>a</p>");
        await runAggregation(feedId, [one, { ...one }]);
        expect(storedArticles(feedId)).toHaveLength(1);
      });
    });

    it("skips an article with neither text nor media, and stores nothing for it", async () => {
      const feedId = seedAggregateFeed();

      const rawArticles = [
        {
          name: "Empty Article",
          identifier: "art-empty",
          raw_content: "",
          content: "",
          date: new Date(),
        },
        {
          name: "Real Article",
          identifier: "art-real",
          raw_content: "<p>real body</p>",
          content: "<p>real body</p>",
          date: new Date(),
        },
      ];

      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => rawArticles,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      const aggregateHandler = handlers.getHandler("aggregate");
      const job = makeJob("aggregate", { feedId });

      await aggregateHandler!(job);

      const inserted = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.feedId, feedId))
        .all();
      expect(inserted.map((a) => a.identifier)).toEqual(["art-real"]);

      const lines = logLines(job.id);
      expect(lines.some((line) => line.includes("Empty Article"))).toBe(true);
      expect(lines).toContain(
        "upserted articles: 1 created, 0 updated, 0 unchanged, 1 skipped (empty body)",
      );
    });

    /**
     * The same guard must not drop a legitimately media-only body -- a comic
     * feed's whole article is one `<img>`, and `hasBodyContent()`'s "text or
     * media" rule exists precisely so that case survives (see the "An article
     * with no body is skipped, never stored" note in CLAUDE.md).
     */
    it("keeps an article whose body is media-only, with no text at all", async () => {
      const feedId = seedAggregateFeed();

      const rawArticles = [
        {
          name: "Comic Strip",
          identifier: "art-comic",
          raw_content: "",
          content: '<img src="https://example.com/comic.png">',
          date: new Date(),
        },
      ];

      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => rawArticles,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      const aggregateHandler = handlers.getHandler("aggregate");
      const job = makeJob("aggregate", { feedId });

      await aggregateHandler!(job);

      const inserted = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.feedId, feedId))
        .all();
      expect(inserted.map((a) => a.identifier)).toEqual(["art-comic"]);
    });

    it("logs an updated count when re-aggregating an already-seen article", async () => {
      let feedId = 0;
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }

        const feed = db
          .insert(schema.feeds)
          .values({ name: "Active Feed", userId: user!.id, enabled: true })
          .returning({ id: schema.feeds.id })
          .get();
        feedId = feed.id;

        db.insert(schema.articles)
          .values({
            name: "Stale Title",
            identifier: "art-1",
            feedId,
            date: new Date("2024-01-01"),
          })
          .run();
      });

      // Captured so the assertion below can be about the *id*, not just the
      // row count -- see the comment on that assertion.
      const originalId = client
        .getDb()
        .select({ id: schema.articles.id })
        .from(schema.articles)
        .where(eq(schema.articles.feedId, feedId))
        .get()!.id;

      const rawArticles = [
        {
          name: "Article One Updated",
          identifier: "art-1",
          raw_content: "<p>fresh</p>",
          content: "<p>fresh</p>",
          date: new Date(),
        },
      ];

      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => rawArticles,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      const aggregateHandler = handlers.getHandler("aggregate");
      const job = makeJob("aggregate", { feedId });

      await aggregateHandler!(job);

      const stillOne = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.feedId, feedId))
        .all();
      expect(stillOne).toHaveLength(1);
      expect(stillOne[0].name).toBe("Article One Updated");
      // **The id survives a content change, and that is a client contract,
      // not an implementation detail.** A changed article is an UPDATE keyed
      // on `(feedId, identifier)`, never a delete-and-reinsert, so every id a
      // client has stored stays valid across an edit at the source. The row
      // count above cannot prove that on its own -- it would read exactly the
      // same if the handler had dropped the row and inserted a fresh one,
      // which would hand every synced client a new id for an article it
      // already had and, on a timeline sorted by recency, surface it as
      // brand new. `articles.id` is `autoincrement`, so a reinsert cannot
      // reuse the old value and this assertion really does distinguish the
      // two.
      expect(stillOne[0].id).toBe(originalId);

      const lines = logLines(job.id);
      expect(lines).toContain('aggregating feed "Active Feed" (full_website)');
      expect(lines).toContain("fetched 1 articles");
      expect(lines).toContain("upserted articles: 0 created, 1 updated, 0 unchanged");
    });

    it("stops the article loop once cancellation is requested, keeping already-processed articles", async () => {
      let feedId = 0;
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }

        const feed = db
          .insert(schema.feeds)
          .values({ name: "Active Feed", userId: user!.id, enabled: true })
          .returning({ id: schema.feeds.id })
          .get();
        feedId = feed.id;
      });

      const rawArticles = [
        {
          name: "One",
          identifier: "art-1",
          raw_content: "<p>1</p>",
          content: "<p>1</p>",
          date: new Date(),
        },
        {
          name: "Two",
          identifier: "art-2",
          raw_content: "<p>2</p>",
          content: "<p>2</p>",
          date: new Date(),
        },
        {
          name: "Three",
          identifier: "art-3",
          raw_content: "<p>3</p>",
          content: "<p>3</p>",
          date: new Date(),
        },
      ];

      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => rawArticles,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      vi.mocked(queue.isCancelRequested).mockReturnValueOnce(false).mockReturnValueOnce(true);

      const aggregateHandler = handlers.getHandler("aggregate");
      const job = makeJob("aggregate", { feedId });

      const { JobCancelledError } = await import("../errors");
      await expect(aggregateHandler!(job)).rejects.toThrow(JobCancelledError);

      const inserted = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.feedId, feedId))
        .all();
      expect(inserted).toHaveLength(1);
    });

    it("does not rewrite an article whose content is unchanged", async () => {
      const feedId = seedAggregateFeed();

      const rawArticles = [
        {
          name: "Article One",
          identifier: "art-1",
          raw_content: "<p>one</p>",
          content: "<p>one</p>",
          date: new Date("2026-01-01T00:00:00.000Z"),
        },
      ];

      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => rawArticles,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      const aggregateHandler = handlers.getHandler("aggregate");

      await aggregateHandler!(makeJob("aggregate", { feedId }));

      // `updatedAt` is `mode: "timestamp"` -- second granularity -- and the two
      // runs here are milliseconds apart, so comparing the two values as-is
      // passes even when the row really was rewritten. Stamp an old value
      // first: now only a genuine skip can leave it in place.
      client.writeTransaction((db) => {
        db.run(sql`UPDATE articles SET updated_at = 1000000000 WHERE feed_id = ${feedId}`);
      });

      const first = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.feedId, feedId))
        .get();
      expect(first!.updatedAt.getTime()).toBe(1_000_000_000_000);
      const firstBlocks = client
        .getDb()
        .select()
        .from(schema.articleBlocks)
        .where(eq(schema.articleBlocks.articleId, first!.id))
        .all();

      const secondJob = makeJob("aggregate", { feedId });
      await aggregateHandler!(secondJob);

      const second = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.feedId, feedId))
        .get();
      const secondBlocks = client
        .getDb()
        .select()
        .from(schema.articleBlocks)
        .where(eq(schema.articleBlocks.articleId, first!.id))
        .all();

      // The row was not touched: updatedAt did not advance, so this article
      // does not re-enter /api/v1's sync `updated` stream.
      expect(second!.updatedAt.getTime()).toBe(first!.updatedAt.getTime());
      // The block tree was not deleted and reinserted: same rows, same ids.
      expect(secondBlocks.map((b) => b.id)).toEqual(firstBlocks.map((b) => b.id));
      expect(firstBlocks.length).toBeGreaterThan(0);
      expect(logLines(secondJob.id)).toContain(
        "upserted articles: 0 created, 0 updated, 1 unchanged",
      );
    });

    it("calls AI for a new article and never again while it stays unchanged", async () => {
      // The cost guarantee, end to end. AI runs in this handler now, *below*
      // the contentHash check -- so an article the feed keeps returning
      // unchanged (the normal case for a 30-minute interval against a site that
      // publishes a few times a day) costs one request ever, not one per run.
      vi.resetModules();
      const applyAiMock = vi.fn(async (input: { title: string; blocks: unknown[] }) => ({
        title: input.title,
        blocks: input.blocks,
        outcome: { status: "applied" },
      }));
      vi.doMock("@/lib/ai/run", async (importOriginal) => {
        const actual = await importOriginal<typeof import("@/lib/ai/run")>();
        return { ...actual, applyAiToBlocks: applyAiMock };
      });
      const rawArticles = [
        {
          name: "Fingerprinted",
          identifier: "https://example.com/fp",
          raw_content: "",
          content: "<p>Body.</p>",
          date: new Date("2026-01-01T00:00:00.000Z"),
        },
      ];
      handlers = await import("./index");
      // The hoisted `vi.mock` factory, not a `doMock`: `vi.resetModules()`
      // clears the module registry but not the mocks registry (see
      // `beforeEach`), so a `doMock` here would stand for every later test in
      // this file -- which is why the tests that do use one are grouped at the
      // end.
      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => rawArticles,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      let feedId = 0;
      client.writeTransaction((db) => {
        db.insert(schema.users).values({ id: "ai-agg", email: "ai-agg@example.com" }).run();
        db.insert(schema.userSettings)
          .values({
            userId: "ai-agg",
            activeAiProvider: "openai",
            openaiEnabled: true,
            openaiApiKey: "sk-test",
            aiRequestDelay: 0,
          })
          .run();
        feedId = db
          .insert(schema.feeds)
          .values({
            name: "Feed",
            userId: "ai-agg",
            options: { ai_summarize: true },
          })
          .returning({ id: schema.feeds.id })
          .get().id;
      });

      const aggregateHandler = handlers.getHandler("aggregate");

      await aggregateHandler!(makeJob("aggregate", { feedId }));
      expect(applyAiMock).toHaveBeenCalledTimes(1);

      const secondJob = makeJob("aggregate", { feedId });
      await aggregateHandler!(secondJob);

      // Same source article, so the stored fingerprint still matches and the
      // handler `continue`s before it ever reaches the provider.
      expect(applyAiMock).toHaveBeenCalledTimes(1);
      expect(logLines(secondJob.id)).toContain(
        "upserted articles: 0 created, 0 updated, 1 unchanged",
      );

      // `vi.resetModules()` clears the module registry but not the mocks
      // registry (see `beforeEach`), so a `doMock` left in place here would
      // stand for every later test in this file.
      vi.doUnmock("@/lib/ai/run");
    });

    it("calls AI again once the source article really changes", async () => {
      vi.resetModules();
      const applyAiMock = vi.fn(async (input: { title: string; blocks: unknown[] }) => ({
        title: input.title,
        blocks: input.blocks,
        outcome: { status: "applied" },
      }));
      vi.doMock("@/lib/ai/run", async (importOriginal) => {
        const actual = await importOriginal<typeof import("@/lib/ai/run")>();
        return { ...actual, applyAiToBlocks: applyAiMock };
      });
      const raw = {
        name: "Changing",
        identifier: "https://example.com/ch",
        raw_content: "",
        content: "<p>First body.</p>",
        date: new Date("2026-01-01T00:00:00.000Z"),
      };
      handlers = await import("./index");
      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => [raw],
      } as unknown as ReturnType<typeof factory.createAggregator>);

      let feedId = 0;
      client.writeTransaction((db) => {
        db.insert(schema.users).values({ id: "ai-ch", email: "ai-ch@example.com" }).run();
        db.insert(schema.userSettings)
          .values({ userId: "ai-ch", activeAiProvider: "openai", aiRequestDelay: 0 })
          .run();
        feedId = db
          .insert(schema.feeds)
          .values({ name: "Feed", userId: "ai-ch", options: { ai_summarize: true } })
          .returning({ id: schema.feeds.id })
          .get().id;
      });

      const aggregateHandler = handlers.getHandler("aggregate");
      await aggregateHandler!(makeJob("aggregate", { feedId }));
      expect(applyAiMock).toHaveBeenCalledTimes(1);

      raw.content = "<p>Second, genuinely different body.</p>";
      await aggregateHandler!(makeJob("aggregate", { feedId }));

      // The skip must not become a permanent block: a real edit upstream has to
      // reach the provider again, or the article keeps a summary of text that no
      // longer exists.
      expect(applyAiMock).toHaveBeenCalledTimes(2);

      vi.doUnmock("@/lib/ai/run");
    });

    it("withholds the content fingerprint and retries the AI stage when it dropped media", async () => {
      // Task 7: `applyAiToBlocks()` reports `droppedMedia: true` when the model
      // dropped a non-lead media/code placeholder. The fingerprint here is a
      // hash of the unchanged *source*, so writing it as usual would make the
      // next run's comparison match and skip -- losing that media for the life
      // of this source article. Withholding it costs a retry (and a repeated
      // provider request) instead of a permanent loss.
      vi.resetModules();
      const applyAiMock = vi.fn(async (input: { title: string; blocks: unknown[] }) => ({
        title: input.title,
        blocks: input.blocks,
        outcome: { status: "applied" },
        droppedMedia: true,
      }));
      vi.doMock("@/lib/ai/run", async (importOriginal) => {
        const actual = await importOriginal<typeof import("@/lib/ai/run")>();
        return { ...actual, applyAiToBlocks: applyAiMock };
      });
      const rawArticles = [
        {
          name: "Degraded",
          identifier: "https://example.com/degraded",
          raw_content: "",
          content: "<p>Body.</p>",
          date: new Date("2026-01-01T00:00:00.000Z"),
        },
      ];
      handlers = await import("./index");
      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => rawArticles,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      let feedId = 0;
      client.writeTransaction((db) => {
        db.insert(schema.users).values({ id: "ai-dropped", email: "ai-dropped@example.com" }).run();
        db.insert(schema.userSettings)
          .values({ userId: "ai-dropped", activeAiProvider: "openai", aiRequestDelay: 0 })
          .run();
        feedId = db
          .insert(schema.feeds)
          .values({ name: "Feed", userId: "ai-dropped", options: { ai_improve_writing: true } })
          .returning({ id: schema.feeds.id })
          .get().id;
      });

      const aggregateHandler = handlers.getHandler("aggregate");
      const firstJob = makeJob("aggregate", { feedId });
      await aggregateHandler!(firstJob);
      expect(applyAiMock).toHaveBeenCalledTimes(1);

      const stored = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.identifier, "https://example.com/degraded"))
        .get();
      // The row and its blocks are still stored -- this is not the
      // write-nothing `failed` arm -- but the fingerprint is withheld.
      expect(stored?.contentHash).toBeNull();
      expect(logLines(firstJob.id).join("\n")).toContain("withholding the content fingerprint");

      // Same, unchanged source article. With a normal (non-null) fingerprint
      // this would skip and never call AI again -- the whole point of the
      // guarantee under test is that it does not skip here.
      const secondJob = makeJob("aggregate", { feedId });
      await aggregateHandler!(secondJob);
      expect(applyAiMock).toHaveBeenCalledTimes(2);

      vi.doUnmock("@/lib/ai/run");
    });

    it("stores a degraded rewrite (kept, not discarded) and logs it, rather than skipping the article whole", async () => {
      // Task 7: `missingSummary` with a rewrite that did come back is
      // `degraded`, not `failed` -- `ai.blocks`/`ai.title` are a genuine
      // applied rewrite, not `input` echoed back. Discarding it the way the
      // handler discards a real `failed` outcome would throw away a rewrite
      // that succeeded over one field (the summary) that didn't.
      vi.resetModules();
      const applyAiMock = vi.fn(async () => ({
        title: "Rewritten Title",
        blocks: [{ kind: "paragraph", runs: [{ text: "Rewritten body." }] }],
        outcome: { status: "degraded", reason: "missingSummary" },
        requested: true,
        droppedMedia: false,
      }));
      vi.doMock("@/lib/ai/run", async (importOriginal) => {
        const actual = await importOriginal<typeof import("@/lib/ai/run")>();
        return { ...actual, applyAiToBlocks: applyAiMock };
      });
      const rawArticles = [
        {
          name: "Original",
          identifier: "https://example.com/degraded-summary",
          raw_content: "",
          content: "<p>Body.</p>",
          date: new Date("2026-01-01T00:00:00.000Z"),
        },
      ];
      handlers = await import("./index");
      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => rawArticles,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      let feedId = 0;
      client.writeTransaction((db) => {
        db.insert(schema.users).values({ id: "ai-degr", email: "ai-degr@example.com" }).run();
        db.insert(schema.userSettings)
          .values({ userId: "ai-degr", activeAiProvider: "openai", aiRequestDelay: 0 })
          .run();
        feedId = db
          .insert(schema.feeds)
          .values({
            name: "Feed",
            userId: "ai-degr",
            options: { ai_improve_writing: true, ai_summarize: true },
          })
          .returning({ id: schema.feeds.id })
          .get().id;
      });

      const aggregateHandler = handlers.getHandler("aggregate");
      const job = makeJob("aggregate", { feedId });
      await aggregateHandler!(job);

      const stored = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.identifier, "https://example.com/degraded-summary"))
        .get();
      // Stored, with the rewrite kept -- not skipped whole like a real failure.
      expect(stored?.name).toBe("Rewritten Title");
      // No droppedMedia here, so the fingerprint is written as usual.
      expect(stored?.contentHash).not.toBeNull();
      expect(logLines(job.id).join("\n")).toContain("degraded AI result");
      expect(logLines(job.id).join("\n")).toMatch(/upserted articles: 1 created/);
      // The job's own summary line counts this the same way the pre-existing
      // `aiFailed`/`skipped (AI: ...)` counter does, for parity: a run that
      // stored a degraded article should say so in its one-line summary, not
      // just in the per-article log line above.
      expect(logLines(job.id)).toContain(
        "upserted articles: 1 created, 0 updated, 0 unchanged, 1 stored degraded (AI: missingSummary)",
      );

      vi.doUnmock("@/lib/ai/run");
    });

    it("does not pace requests the AI stage never made", async () => {
      // `aiRequestDelay` spaces *provider requests*, and the handler cannot
      // decide on its own which loop iterations made one: `applyAiToBlocks()`
      // has its own reasons to decline (no active provider, a custom prompt
      // that is whitespace) and answers `requested: false` when it does. Paced
      // off the feed's options instead, a feed with AI switched on but no usable
      // provider slept between every article for requests that were never sent
      // -- five seconds each here, which is what this asserts is not happening.
      vi.resetModules();
      const applyAiMock = vi.fn(async (input: { title: string; blocks: unknown[] }) => ({
        title: input.title,
        blocks: input.blocks,
        outcome: { status: "skipped", reason: "noProvider" },
        requested: false,
      }));
      vi.doMock("@/lib/ai/run", async (importOriginal) => {
        const actual = await importOriginal<typeof import("@/lib/ai/run")>();
        return { ...actual, applyAiToBlocks: applyAiMock };
      });
      const rawArticles = [1, 2, 3].map((n) => ({
        name: `Unpaced ${n}`,
        identifier: `https://example.com/unpaced-${n}`,
        raw_content: "",
        content: `<p>Body ${n}.</p>`,
        date: new Date("2026-01-01T00:00:00.000Z"),
      }));
      handlers = await import("./index");
      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => rawArticles,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      let feedId = 0;
      client.writeTransaction((db) => {
        db.insert(schema.users).values({ id: "ai-pace", email: "ai-pace@example.com" }).run();
        db.insert(schema.userSettings)
          .values({ userId: "ai-pace", activeAiProvider: "", aiRequestDelay: 5 })
          .run();
        feedId = db
          .insert(schema.feeds)
          .values({ name: "Feed", userId: "ai-pace", options: { ai_summarize: true } })
          .returning({ id: schema.feeds.id })
          .get().id;
      });

      const started = Date.now();
      await handlers.getHandler("aggregate")!(makeJob("aggregate", { feedId }));
      const elapsed = Date.now() - started;

      expect(applyAiMock).toHaveBeenCalledTimes(3);
      // Two sleeps of five seconds each is what the old gate would have cost.
      expect(elapsed).toBeLessThan(2000);

      vi.doUnmock("@/lib/ai/run");
    });

    it("rewrites an article when new comments are appended to its body", async () => {
      const feedId = seedAggregateFeed();

      const withoutComment = {
        name: "Reddit Post",
        identifier: "art-1",
        raw_content: "<p>post</p>",
        content: "<p>post</p>",
        date: new Date("2026-01-01T00:00:00.000Z"),
      };
      // What the Reddit aggregator actually produces on a later run: the
      // comment section is rendered into the article body, so a new comment
      // changes the content the block tree is built from.
      const withComment = {
        ...withoutComment,
        raw_content:
          "<p>post</p><blockquote><p><strong>ada</strong></p><div>nice</div></blockquote>",
        content: "<p>post</p><blockquote><p><strong>ada</strong></p><div>nice</div></blockquote>",
      };

      const factory = await import("@/lib/aggregators/factory");
      const aggregateHandler = handlers.getHandler("aggregate");

      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => [withoutComment],
      } as unknown as ReturnType<typeof factory.createAggregator>);
      await aggregateHandler!(makeJob("aggregate", { feedId }));

      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => [withComment],
      } as unknown as ReturnType<typeof factory.createAggregator>);
      const secondJob = makeJob("aggregate", { feedId });
      await aggregateHandler!(secondJob);

      const row = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.feedId, feedId))
        .get();
      expect(row!.plainText).toContain("nice");
      expect(logLines(secondJob.id)).toContain(
        "upserted articles: 0 created, 1 updated, 0 unchanged",
      );
    });

    it("still skips on a later run for a feed whose articles carry no date", async () => {
      const feedId = seedAggregateFeed();

      // No `date` field at all: the handler falls back to `new Date()`.
      // Hashing the stored value would differ on every run and the skip would
      // never fire.
      const rawArticles = [
        { name: "Undated", identifier: "art-1", raw_content: "<p>x</p>", content: "<p>x</p>" },
      ];

      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => rawArticles,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      const aggregateHandler = handlers.getHandler("aggregate");
      await aggregateHandler!(makeJob("aggregate", { feedId }));
      const secondJob = makeJob("aggregate", { feedId });
      await aggregateHandler!(secondJob);

      expect(logLines(secondJob.id)).toContain(
        "upserted articles: 0 created, 0 updated, 1 unchanged",
      );
    });

    it("rewrites an article whose stored contentHash is null", async () => {
      const feedId = seedAggregateFeed();

      // Every row that predates the column is in this state. It must be
      // treated as changed exactly once, then settle.
      client.writeTransaction((db) => {
        db.insert(schema.articles)
          .values({
            name: "Legacy",
            identifier: "art-1",
            feedId,
            date: new Date("2026-01-01T00:00:00.000Z"),
            contentHash: null,
          })
          .run();
      });

      const rawArticles = [
        {
          name: "Legacy",
          identifier: "art-1",
          raw_content: "<p>x</p>",
          content: "<p>x</p>",
          date: new Date("2026-01-01T00:00:00.000Z"),
        },
      ];

      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => rawArticles,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      const aggregateHandler = handlers.getHandler("aggregate");
      const firstJob = makeJob("aggregate", { feedId });
      await aggregateHandler!(firstJob);
      expect(logLines(firstJob.id)).toContain(
        "upserted articles: 0 created, 1 updated, 0 unchanged",
      );

      const secondJob = makeJob("aggregate", { feedId });
      await aggregateHandler!(secondJob);
      expect(logLines(secondJob.id)).toContain(
        "upserted articles: 0 created, 0 updated, 1 unchanged",
      );
    });

    /**
     * **A comment is not the article.** `formatArticleContent()` renders the
     * comment section into the same body the block tree is parsed from, so
     * this used to rewrite the row -- deleting and reinserting the block tree,
     * spending an AI request on a feed with AI options, and pushing the
     * article back into `/api/v1`'s sync `updated` stream -- every time a
     * thread got busier. The fingerprint now cuts that section off, and
     * ignores the raw page too, which is where the scraping aggregators get
     * their comments from.
     */
    /**
     * **A manual reload wins over the next aggregation run.**
     *
     * Reload used to null `contentHash`, which made every reload provisional:
     * the next cycle re-derived the article from the feed and discarded what an
     * operator had just asked for. Keeping the stored fingerprint -- which is
     * taken over the article as fetched from *source*, not over the bytes
     * stored -- is what makes the reload stand while the source is unchanged,
     * and still lets a genuine upstream edit replace it.
     */
    it("keeps a reloaded article until the source itself changes", async () => {
      const feedId = seedAggregateFeed();
      const source = {
        name: "Article One",
        identifier: "https://example.com/art-1",
        raw_content: "",
        content: "<p>as the feed listed it</p>",
        date: new Date("2026-01-01T00:00:00.000Z"),
      };

      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => [source],
        fetchArticleContent: vi.fn().mockResolvedValue("<p>the operator's refetch</p>"),
        extractHeaderElement: async () => null,
        extractContent: (html: string) => html,
        processContent: (html: string) => html,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      const aggregateHandler = handlers.getHandler("aggregate");
      const reloadHandler = handlers.getHandler("article.reload");

      await aggregateHandler!(makeJob("aggregate", { feedId }));
      const article = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.feedId, feedId))
        .get()!;
      const aggregatedHash = article.contentHash;

      await reloadHandler!(makeJob("article.reload", { articleId: article.id }));
      const reloaded = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, article.id))
        .get()!;
      expect(reloaded.plainText).toContain("the operator's refetch");
      // Preserved rather than nulled: it still describes the source this row
      // came from, which the reload did not change.
      expect(reloaded.contentHash).toBe(aggregatedHash);

      client.writeTransaction((db) => {
        db.run(sql`UPDATE articles SET updated_at = 1000000000 WHERE feed_id = ${feedId}`);
      });

      const nextJob = makeJob("aggregate", { feedId });
      await aggregateHandler!(nextJob);

      const after = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, article.id))
        .get()!;
      expect(after.plainText).toContain("the operator's refetch");
      expect(after.plainText).not.toContain("as the feed listed it");
      expect(after.updatedAt.getTime()).toBe(1_000_000_000_000);
      expect(logLines(nextJob.id)).toContain(
        "upserted articles: 0 created, 0 updated, 1 unchanged",
      );

      // An upstream edit still wins: the fingerprint describes the source, so
      // once it moves they no longer match.
      source.content = "<p>as the feed listed it, corrected upstream</p>";
      const editJob = makeJob("aggregate", { feedId });
      await aggregateHandler!(editJob);
      const afterEdit = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, article.id))
        .get()!;
      expect(afterEdit.plainText).toContain("corrected upstream");
    });

    /**
     * **An article whose AI stage failed is skipped whole, not stored
     * un-processed.**
     *
     * The feed asked for this article to be translated and it wasn't, so what
     * is in hand is not the article this feed is configured to have. Stored
     * anyway it appeared in its original language and stayed that way until
     * its source happened to change. Writing nothing costs a cycle's delay and
     * lets the next run add it whole.
     */
    describe("an article whose AI stage did not complete", () => {
      /** A feed with translation on, whose provider answers 429 every time. */
      function seedTranslatingFeed(): number {
        let feedId = 0;
        client.writeTransaction((db) => {
          db.insert(schema.users)
            .values({ id: "ai-user", email: "ai-user@example.com" })
            .onConflictDoNothing()
            .run();
          db.insert(schema.userSettings)
            .values({
              userId: "ai-user",
              activeAiProvider: "gemini",
              geminiEnabled: true,
              geminiApiKey: "test-key",
              aiMaxRetries: 0,
              aiRequestDelay: 0,
            })
            .onConflictDoNothing()
            .run();
          const feed = db
            .insert(schema.feeds)
            .values({
              name: "Translating Feed",
              userId: "ai-user",
              enabled: true,
              options: { ai_translate: true, ai_translate_language: "German" },
            })
            .returning({ id: schema.feeds.id })
            .get();
          feedId = feed.id;
        });
        return feedId;
      }

      const RAW = {
        name: "Untranslated",
        identifier: "art-1",
        raw_content: "",
        content: "<p>original language</p>",
        date: new Date("2026-01-01T00:00:00.000Z"),
      };

      function failingProvider() {
        return vi.fn().mockResolvedValue({
          ok: false,
          status: 429,
          statusText: "Too Many Requests",
          json: async () => ({}),
        } as Response);
      }

      it("stores nothing for a new article, and adds it whole once AI succeeds", async () => {
        const feedId = seedTranslatingFeed();
        const factory = await import("@/lib/aggregators/factory");
        vi.mocked(factory.createAggregator).mockReturnValue({
          aggregate: async () => [{ ...RAW }],
        } as unknown as ReturnType<typeof factory.createAggregator>);

        const aggregateHandler = handlers.getHandler("aggregate");
        const originalFetch = globalThis.fetch;
        globalThis.fetch = failingProvider() as unknown as typeof fetch;

        try {
          const failedJob = makeJob("aggregate", { feedId });
          await aggregateHandler!(failedJob);

          // Nothing at all -- not an untranslated row waiting to be noticed.
          expect(
            client
              .getDb()
              .select()
              .from(schema.articles)
              .where(eq(schema.articles.feedId, feedId))
              .all(),
          ).toHaveLength(0);
          const lines = logLines(failedJob.id);
          expect(lines.some((l) => l.includes("AI processing did not complete"))).toBe(true);
          expect(
            lines.some((l) => l.includes("0 created, 0 updated, 0 unchanged, 1 skipped")),
          ).toBe(true);

          // The provider recovers: the same feed item is now stored complete.
          globalThis.fetch = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({
              candidates: [
                {
                  content: {
                    parts: [
                      // The shape `applyAiToBlocks()` parses: a title and the
                      // document as text in its notation (see run.test.ts).
                      { text: JSON.stringify({ title: "Übersetzt", document: "ursprache" }) },
                    ],
                  },
                },
              ],
            }),
          } as Response) as unknown as typeof fetch;

          const healingJob = makeJob("aggregate", { feedId });
          await aggregateHandler!(healingJob);

          const stored = client
            .getDb()
            .select()
            .from(schema.articles)
            .where(eq(schema.articles.feedId, feedId))
            .get();
          expect(stored).toBeDefined();
          expect(stored!.contentHash).not.toBeNull();
        } finally {
          globalThis.fetch = originalFetch;
        }
      });

      it("leaves an article it already stored untouched", async () => {
        const feedId = seedTranslatingFeed();
        let articleId = 0;
        client.writeTransaction((db) => {
          const row = db
            .insert(schema.articles)
            .values({
              feedId,
              name: "Übersetzt",
              identifier: RAW.identifier,
              plainText: "ursprache",
              date: RAW.date,
              contentHash: "an-older-fingerprint",
            })
            .returning({ id: schema.articles.id })
            .get();
          articleId = row.id;
          db.run(sql`UPDATE articles SET updated_at = 1000000000 WHERE feed_id = ${feedId}`);
        });

        const factory = await import("@/lib/aggregators/factory");
        vi.mocked(factory.createAggregator).mockReturnValue({
          aggregate: async () => [{ ...RAW }],
        } as unknown as ReturnType<typeof factory.createAggregator>);

        const originalFetch = globalThis.fetch;
        globalThis.fetch = failingProvider() as unknown as typeof fetch;

        try {
          await handlers.getHandler("aggregate")!(makeJob("aggregate", { feedId }));

          const row = client
            .getDb()
            .select()
            .from(schema.articles)
            .where(eq(schema.articles.id, articleId))
            .get()!;
          // The stored version may well be the successfully translated one --
          // overwriting it with the original language over a transient 429 is
          // the downgrade this skip exists to prevent.
          expect(row.plainText).toBe("ursprache");
          expect(row.contentHash).toBe("an-older-fingerprint");
          expect(row.updatedAt.getTime()).toBe(1_000_000_000_000);
        } finally {
          globalThis.fetch = originalFetch;
        }
      });
    });

    it("leaves an article alone when only its comments changed", async () => {
      const feedId = seedAggregateFeed();
      const body = `<section data-sanitized-class="article-content"><p>post</p></section>`;
      const withoutComment = {
        name: "Reddit Post",
        identifier: "art-1",
        raw_content: "<html>page v1</html>",
        content: body,
        date: new Date("2026-01-01T00:00:00.000Z"),
      };
      const withComment = {
        ...withoutComment,
        raw_content: "<html>page v2</html>",
        content:
          `${body}\n\n<section data-sanitized-class="article-comments">` +
          `<blockquote><p><strong>ada</strong></p><div>nice</div></blockquote></section>`,
      };

      const factory = await import("@/lib/aggregators/factory");
      const aggregateHandler = handlers.getHandler("aggregate");

      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => [withoutComment],
      } as unknown as ReturnType<typeof factory.createAggregator>);
      await aggregateHandler!(makeJob("aggregate", { feedId }));

      // Age the row: `updatedAt` is second granularity, so both runs land in
      // the same second and an unchanged value would prove nothing.
      client.writeTransaction((db) => {
        db.run(sql`UPDATE articles SET updated_at = 1000000000 WHERE feed_id = ${feedId}`);
      });

      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => [withComment],
      } as unknown as ReturnType<typeof factory.createAggregator>);
      const secondJob = makeJob("aggregate", { feedId });
      await aggregateHandler!(secondJob);

      const row = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.feedId, feedId))
        .get();
      expect(row!.plainText).not.toContain("nice");
      expect(row!.updatedAt.getTime()).toBe(1_000_000_000_000);
      expect(logLines(secondJob.id)).toContain(
        "upserted articles: 0 created, 0 updated, 1 unchanged",
      );
    });

    it("rewrites an article when its own content changes, comments and all", async () => {
      const feedId = seedAggregateFeed();
      const comments =
        `<section data-sanitized-class="article-comments">` +
        `<blockquote><p><strong>ada</strong></p><div>nice</div></blockquote></section>`;
      const first = {
        name: "Reddit Post",
        identifier: "art-1",
        raw_content: "",
        content: `<section data-sanitized-class="article-content"><p>post</p></section>\n\n${comments}`,
        date: new Date("2026-01-01T00:00:00.000Z"),
      };
      // The body itself was edited upstream. The comment section rides along --
      // the exclusion is about what *triggers* a rewrite, not what gets stored.
      const edited = {
        ...first,
        content: `<section data-sanitized-class="article-content"><p>post, corrected</p></section>\n\n${comments}`,
      };

      const factory = await import("@/lib/aggregators/factory");
      const aggregateHandler = handlers.getHandler("aggregate");

      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => [first],
      } as unknown as ReturnType<typeof factory.createAggregator>);
      await aggregateHandler!(makeJob("aggregate", { feedId }));

      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => [edited],
      } as unknown as ReturnType<typeof factory.createAggregator>);
      const secondJob = makeJob("aggregate", { feedId });
      await aggregateHandler!(secondJob);

      const row = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.feedId, feedId))
        .get();
      expect(row!.plainText).toContain("corrected");
      expect(row!.plainText).toContain("nice");
      expect(logLines(secondJob.id)).toContain(
        "upserted articles: 0 created, 1 updated, 0 unchanged",
      );
    });

    it("re-aggregates an article whose content a failed reload replaced with an error notice", async () => {
      const feedId = seedAggregateFeed();

      const raw = {
        name: "Article One",
        identifier: "https://example.com/art-1",
        raw_content: "<p>real body</p>",
        content: "<p>real body</p>",
        date: new Date("2026-01-01T00:00:00.000Z"),
      };

      const factory = await import("@/lib/aggregators/factory");
      // One aggregator object serving both handlers: `aggregate` for the
      // aggregation runs, the reload surface for the reload in between --
      // whose fetch fails, which is what makes reload write error blocks.
      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => [raw],
        fetchArticleContent: vi.fn().mockRejectedValue(new Error("HTTP 404 Not Found")),
        extractHeaderElement: async () => null,
        extractContent: (html: string) => html,
        processContent: (html: string) => html,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      const aggregateHandler = handlers.getHandler("aggregate");
      const reloadHandler = handlers.getHandler("article.reload");

      await aggregateHandler!(makeJob("aggregate", { feedId }));
      const article = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.feedId, feedId))
        .get();
      expect(article!.plainText).toContain("real body");

      // A failed reload overwrites the body with an error notice. Before this
      // fix the stored contentHash still described the *old* content, so the
      // next aggregation cycle skipped the row and the error notice was
      // permanent -- an article that could never heal itself again.
      await reloadHandler!(makeJob("article.reload", { articleId: article!.id }));
      const broken = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, article!.id))
        .get();
      expect(broken!.plainText).toContain("could not be reloaded");

      const healingJob = makeJob("aggregate", { feedId });
      await aggregateHandler!(healingJob);

      const healed = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, article!.id))
        .get();
      expect(healed!.plainText).toContain("real body");
      expect(healed!.plainText).not.toContain("could not be reloaded");
      expect(logLines(healingJob.id)).toContain(
        "upserted articles: 0 created, 1 updated, 0 unchanged",
      );
    });

    it("keeps the write-loop's progress() calls to a small, bounded number of distinct values for a large feed", async () => {
      // This pins the property that actually turns 200 progress() calls into
      // roughly 20 writes/SSE events: the per-article expression in
      // aggregate.ts is `80 + Math.floor(((i + 1) / total) * 20)`, which only
      // takes on ~20 distinct integers no matter how large `total` is, and
      // progress()'s own read-before-write dedupe (queue.ts) only publishes
      // on a genuine change. Nothing here exercises that dedupe directly --
      // this test is about the *input* to it. If someone widened the
      // expression's resolution (say, to `Math.floor(((i + 1) / total) *
      // 2000)`), every one of those 200 calls would produce a distinct
      // percentage, defeating the dedupe entirely: 200 write transactions
      // and 200 SSE frames per job instead of ~20. That regression would not
      // fail any test that only checks final state (all of them settle on
      // progress: 100 either way), so the assertion below is on the *number
      // of distinct values requested*, not on the final progress.
      const feedId = seedAggregateFeed();
      const total = 200;
      const rawArticles = Array.from({ length: total }, (_, i) => ({
        name: `Article ${i}`,
        identifier: `art-${i}`,
        raw_content: `<p>body ${i}</p>`,
        content: `<p>body ${i}</p>`,
        date: new Date(),
      }));

      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        aggregate: async () => rawArticles,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      const progressSpy = vi.spyOn(queue, "progress");

      const aggregateHandler = handlers.getHandler("aggregate");
      const job = makeJob("aggregate", { feedId });
      await aggregateHandler!(job);

      const percentagesRequested = progressSpy.mock.calls
        .filter(([id]) => id === job.id)
        .map(([, percent]) => percent);

      expect(percentagesRequested.length).toBe(total);

      const distinctCount = new Set(percentagesRequested).size;
      // The write loop's expression only spans the 80-100 range and steps by
      // 1/20th of the way through `total` articles each time it advances --
      // 21 possible integer values (80 through 100 inclusive), never more,
      // regardless of `total`. A generous upper bound (25) keeps this test
      // from being brittle about the exact boundary rounding while still
      // catching an order-of-magnitude regression like the one described
      // above.
      expect(distinctCount).toBeLessThanOrEqual(25);
      expect(distinctCount).toBeGreaterThan(1);
    });
  });

  describe("logo", () => {
    it("logs and returns when the feed row is not found", async () => {
      const logoModule = await import("@/lib/feeds/logo");

      const logoHandler = handlers.getHandler("feed.logo");
      expect(logoHandler).toBeDefined();

      const job = makeJob("feed.logo", { feedId: 999_999 });

      await logoHandler!(job);

      expect(logoModule.discoverLogo).not.toHaveBeenCalled();
      const lines = logLines(job.id);
      expect(lines).toEqual(["feed not found, skipping"]);
    });

    it("logs and returns when no logo source is configured", async () => {
      let feedId = 0;
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }

        const feed = db
          .insert(schema.feeds)
          .values({ name: "No Source Feed", userId: user!.id, identifier: "", logoSourceUrl: "" })
          .returning({ id: schema.feeds.id })
          .get();
        feedId = feed.id;
      });

      const logoModule = await import("@/lib/feeds/logo");
      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        getSourceUrl: () => "",
        logoImageUrl: async () => null,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      const logoHandler = handlers.getHandler("feed.logo");
      expect(logoHandler).toBeDefined();

      const job = makeJob("feed.logo", { feedId });

      await logoHandler!(job);

      expect(logoModule.discoverLogo).not.toHaveBeenCalled();
      const lines = logLines(job.id);
      expect(lines).toEqual(["no logo source configured, skipping"]);
    });

    it("logs when no logo is found", async () => {
      let feedId = 0;
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }

        const feed = db
          .insert(schema.feeds)
          .values({
            name: "Feed",
            userId: user!.id,
            identifier: "https://example.com",
            logoSourceUrl: "",
          })
          .returning({ id: schema.feeds.id })
          .get();
        feedId = feed.id;
      });

      const logoModule = await import("@/lib/feeds/logo");
      vi.mocked(logoModule.discoverLogo).mockResolvedValue(null);
      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        getSourceUrl: () => "https://example.com",
        logoImageUrl: async () => null,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      const logoHandler = handlers.getHandler("feed.logo");
      const job = makeJob("feed.logo", { feedId });

      await logoHandler!(job);

      expect(logoModule.storeLogo).not.toHaveBeenCalled();
      const lines = logLines(job.id);
      expect(lines).toContain("no logo found");
    });

    it("logs the source url when a logo is stored", async () => {
      let feedId = 0;
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }

        const feed = db
          .insert(schema.feeds)
          .values({
            name: "Feed",
            userId: user!.id,
            identifier: "https://example.com",
            logoSourceUrl: "",
          })
          .returning({ id: schema.feeds.id })
          .get();
        feedId = feed.id;
      });

      const logoUrl = "https://example.com/favicon.ico";
      const logoModule = await import("@/lib/feeds/logo");
      vi.mocked(logoModule.discoverLogo).mockResolvedValue({
        url: logoUrl,
        bytes: Buffer.from("fake-bytes"),
      });
      vi.mocked(logoModule.storeLogo).mockResolvedValue("some-content-hash");
      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        getSourceUrl: () => "https://example.com",
        logoImageUrl: async () => null,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      const logoHandler = handlers.getHandler("feed.logo");
      const job = makeJob("feed.logo", { feedId });

      await logoHandler!(job);

      expect(logoModule.storeLogo).toHaveBeenCalledWith(feedId, expect.any(Buffer), logoUrl);
      const lines = logLines(job.id);
      expect(lines).toContain(`stored logo from ${logoUrl}`);
    });

    it("prefers the aggregator's own logo image over favicon discovery", async () => {
      let feedId = 0;
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }

        const feed = db
          .insert(schema.feeds)
          .values({
            name: "Reddit Feed",
            userId: user!.id,
            identifier: "test",
            aggregator: "reddit",
            logoSourceUrl: "",
          })
          .returning({ id: schema.feeds.id })
          .get();
        feedId = feed.id;
      });

      const apiImageUrl = "https://styles.redditmedia.com/t5_x/icon.png";
      const logoModule = await import("@/lib/feeds/logo");
      vi.mocked(logoModule.fetchIconBytes).mockResolvedValue(Buffer.from("fake-bytes"));
      vi.mocked(logoModule.storeLogo).mockResolvedValue("some-content-hash");
      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        getSourceUrl: () => "https://www.reddit.com/r/test",
        logoImageUrl: async () => apiImageUrl,
      } as unknown as ReturnType<typeof factory.createAggregator>);

      const logoHandler = handlers.getHandler("feed.logo");
      const job = makeJob("feed.logo", { feedId });

      await logoHandler!(job);

      expect(logoModule.discoverLogo).not.toHaveBeenCalled();
      expect(logoModule.fetchIconBytes).toHaveBeenCalledWith(apiImageUrl);
      expect(logoModule.storeLogo).toHaveBeenCalledWith(feedId, expect.any(Buffer), apiImageUrl);
      const lines = logLines(job.id);
      expect(lines).toContain(`stored logo from ${apiImageUrl}`);
    });

    it("falls back to favicon discovery when the aggregator's own logo image can't be fetched", async () => {
      let feedId = 0;
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }

        const feed = db
          .insert(schema.feeds)
          .values({
            name: "Reddit Feed",
            userId: user!.id,
            identifier: "test",
            aggregator: "reddit",
            logoSourceUrl: "",
          })
          .returning({ id: schema.feeds.id })
          .get();
        feedId = feed.id;
      });

      const favUrl = "https://www.reddit.com/favicon.ico";
      const logoModule = await import("@/lib/feeds/logo");
      vi.mocked(logoModule.fetchIconBytes).mockResolvedValue(null);
      vi.mocked(logoModule.discoverLogo).mockResolvedValue({
        url: favUrl,
        bytes: Buffer.from("fake-bytes"),
      });
      vi.mocked(logoModule.storeLogo).mockResolvedValue("some-content-hash");
      const factory = await import("@/lib/aggregators/factory");
      vi.mocked(factory.createAggregator).mockReturnValue({
        getSourceUrl: () => "https://www.reddit.com/r/test",
        logoImageUrl: async () => "https://styles.redditmedia.com/t5_x/icon.png",
      } as unknown as ReturnType<typeof factory.createAggregator>);

      const logoHandler = handlers.getHandler("feed.logo");
      const job = makeJob("feed.logo", { feedId });

      await logoHandler!(job);

      expect(logoModule.discoverLogo).toHaveBeenCalledWith("https://www.reddit.com/r/test");
      expect(logoModule.storeLogo).toHaveBeenCalledWith(feedId, expect.any(Buffer), favUrl);
    });
  });

  describe("reload", () => {
    it("logs and returns early when the payload has no articleId", async () => {
      const reloadHandler = handlers.getHandler("article.reload");
      expect(reloadHandler).toBeDefined();

      const job = makeJob("article.reload", {});

      await reloadHandler!(job);

      const lines = logLines(job.id);
      expect(lines).toEqual(["no articleId in payload, skipping"]);
    });

    it("logs and returns when the article is not found", async () => {
      const reloadHandler = handlers.getHandler("article.reload");
      expect(reloadHandler).toBeDefined();

      const job = makeJob("article.reload", { articleId: 999999 });

      await reloadHandler!(job);

      const lines = logLines(job.id);
      expect(lines).toEqual(["article not found, skipping"]);
    });

    /**
     * The reported Heise case, on the reload path: the page still exists and
     * still fetches, but content selection finds no article body in it -- so
     * `processContent()` returns the header image above an empty wrapper.
     * Writing that replaces a perfectly good stored article with an image.
     */
    async function reloadWithEmptyExtraction(): Promise<{
      articleId: number;
      job: ReturnType<typeof makeJob>;
      error: unknown;
    }> {
      vi.resetModules();
      vi.doMock("@/lib/aggregators/factory", () => ({
        createAggregator: () => ({
          fetchArticleContent: async () => "<html><body><div id='meldung'></div></body></html>",
          extractHeaderElement: async () => null,
          // Every child of the container was stripped by the site's own
          // remove-selectors: markup, but no article in it.
          extractContent: () => "<div id='meldung'></div>",
          processContent: (html: string) =>
            `<figure><img src="https://example.com/header.jpg"></figure>${html}`,
        }),
      }));
      handlers = await import("./index");

      let articleId = 0;
      client.writeTransaction((db) => {
        db.insert(schema.users).values({ id: "empty-user", email: "empty@example.com" }).run();
        const feed = db
          .insert(schema.feeds)
          .values({ name: "Feed", userId: "empty-user" })
          .returning({ id: schema.feeds.id })
          .get();
        const article = db
          .insert(schema.articles)
          .values({
            name: "Has a good body already",
            identifier: "https://example.com/art-empty",
            feedId: feed.id,
            plainText: "The previously stored body.",
            contentHash: "hash-of-the-good-body",
            date: new Date(),
          })
          .returning({ id: schema.articles.id })
          .get();
        articleId = article.id;
      });

      const reloadHandler = handlers.getHandler("article.reload");
      const job = makeJob("article.reload", { articleId });

      let error: unknown = null;
      try {
        await reloadHandler!(job);
      } catch (err) {
        error = err;
      }

      return { articleId, job, error };
    }

    it("fails the job when the reloaded page has no article body", async () => {
      const { error } = await reloadWithEmptyExtraction();

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/no article body/i);
    });

    it("explains the failure in the job log", async () => {
      const { job } = await reloadWithEmptyExtraction();

      expect(logLines(job.id).join("\n")).toMatch(/no article body/i);
    });

    it("leaves the stored article untouched when the reloaded page has no article body", async () => {
      const { articleId } = await reloadWithEmptyExtraction();

      const stored = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, articleId))
        .get();

      expect(stored?.plainText).toBe("The previously stored body.");
      // Untouched means untouched: nulling the fingerprint would make the next
      // aggregation run rewrite a row this reload deliberately did not change.
      expect(stored?.contentHash).toBe("hash-of-the-good-body");
    });

    it("always fetches from source rather than trusting anything already stored", async () => {
      vi.resetModules();
      const fetchArticleContent = vi.fn().mockResolvedValue("<p>Fresh from the source</p>");
      vi.doMock("@/lib/aggregators/factory", () => ({
        createAggregator: () => ({
          fetchArticleContent,
          extractHeaderElement: async () => null,
          extractContent: (html: string) => html,
          processContent: (html: string) => html,
        }),
      }));
      handlers = await import("./index");

      let articleId = 0;
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }

        const feed = db
          .insert(schema.feeds)
          .values({ name: "Feed", userId: user!.id })
          .returning({ id: schema.feeds.id })
          .get();

        const article = db
          .insert(schema.articles)
          .values({
            name: "No Content",
            identifier: "https://example.com/art-1",
            feedId: feed.id,
            date: new Date(),
          })
          .returning({ id: schema.articles.id })
          .get();
        articleId = article.id;
      });

      const reloadHandler = handlers.getHandler("article.reload");
      const job = makeJob("article.reload", { articleId });

      await reloadHandler!(job);

      expect(fetchArticleContent).toHaveBeenCalledWith("https://example.com/art-1");

      const reloaded = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, articleId))
        .get();
      expect(reloaded?.plainText).toContain("Fresh from the source");
    });

    it("hands the refetched page to header extraction instead of fetching it twice", async () => {
      vi.resetModules();
      const fetchArticleContent = vi.fn().mockResolvedValue("<p>Fresh from the source</p>");
      const extractHeaderElement = vi.fn().mockResolvedValue(null);
      vi.doMock("@/lib/aggregators/factory", () => ({
        createAggregator: () => ({
          fetchArticleContent,
          extractHeaderElement,
          extractContent: (html: string) => html,
          processContent: (html: string) => html,
        }),
      }));
      handlers = await import("./index");

      let articleId = 0;
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }

        const feed = db
          .insert(schema.feeds)
          .values({ name: "Feed", userId: user!.id })
          .returning({ id: schema.feeds.id })
          .get();

        const article = db
          .insert(schema.articles)
          .values({
            name: "No Content",
            identifier: "https://example.com/art-1",
            feedId: feed.id,
            date: new Date(),
          })
          .returning({ id: schema.articles.id })
          .get();
        articleId = article.id;
      });

      const reloadHandler = handlers.getHandler("article.reload");
      await reloadHandler!(makeJob("article.reload", { articleId }));

      // The fix lives in `enrichOne()`, but reload reaches it through an
      // `EnrichableAggregator` adapter -- and an adapter entry written
      // `extractHeaderElement: (a) => ...` typechecks perfectly while
      // dropping the page, which puts the duplicate fetch back for reload
      // alone. Without the second argument, `extractHeaderElement()` reaches
      // `ImageExtractor.fetchAndParsePage()`, which fetches this same page
      // again purely to read its og:image.
      expect(fetchArticleContent).toHaveBeenCalledTimes(1);
      expect(extractHeaderElement).toHaveBeenCalledWith(
        expect.objectContaining({ identifier: "https://example.com/art-1" }),
        "<p>Fresh from the source</p>",
      );
    });

    it("fails the job when the feed's AI options are configured but AI processing did not complete -- while still keeping the freshly fetched content", async () => {
      vi.resetModules();
      const fetchArticleContent = vi.fn().mockResolvedValue("<p>Fresh from the source</p>");
      vi.doMock("@/lib/aggregators/factory", () => ({
        createAggregator: () => ({
          fetchArticleContent,
          extractHeaderElement: async () => null,
          extractContent: (html: string) => html,
          processContent: (html: string) => html,
        }),
      }));
      handlers = await import("./index");

      // AI provider replies 429 on every attempt -- applyAiToBlocks() must
      // report this as a failure the job propagates, not a silent skip.
      const originalFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        statusText: "Too Many Requests",
        json: async () => ({}),
      } as Response);

      let articleId = 0;
      client.writeTransaction((db) => {
        const user = db
          .insert(schema.users)
          .values({ id: "ai-user", email: "ai-user@example.com" })
          .returning({ id: schema.users.id })
          .get();
        db.insert(schema.userSettings)
          .values({
            userId: user.id,
            activeAiProvider: "gemini",
            geminiEnabled: true,
            geminiApiKey: "test-key",
            aiMaxRetries: 0,
          })
          .run();

        const feed = db
          .insert(schema.feeds)
          .values({
            name: "Feed",
            userId: user.id,
            options: { ai_translate: true, ai_translate_language: "German" },
          })
          .returning({ id: schema.feeds.id })
          .get();

        const article = db
          .insert(schema.articles)
          .values({
            name: "Has Content",
            identifier: "https://example.com/art-1",
            feedId: feed.id,
            plainText: "stale",
            date: new Date(),
          })
          .returning({ id: schema.articles.id })
          .get();
        articleId = article.id;
      });

      const reloadHandler = handlers.getHandler("article.reload");
      const job = makeJob("article.reload", { articleId });

      try {
        await expect(reloadHandler!(job)).rejects.toThrow(/AI processing did not complete/);

        // The refetch itself succeeded and was saved -- only the AI step failed.
        const reloaded = client
          .getDb()
          .select()
          .from(schema.articles)
          .where(eq(schema.articles.id, articleId))
          .get();
        expect(reloaded?.plainText).toContain("Fresh from the source");

        const lines = logLines(job.id);
        expect(lines).toContain("reloaded article content");
        expect(lines.some((l) => l.includes("providerError"))).toBe(true);
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("does not fail the job for a degraded (not failed) AI outcome, and keeps the rewrite", async () => {
      // Task 7: before this, `missingSummary` with a rewrite that came back was
      // reported as `failed`, so a reload that mostly succeeded (a good
      // rewrite, just no summary) threw and mailed the owner a failure notice.
      // `degraded` is a plain success with a note in the job's own log.
      vi.resetModules();
      vi.doMock("@/lib/aggregators/factory", () => ({
        createAggregator: () => ({
          fetchArticleContent: async () => "<p>Fresh from the source</p>",
          extractHeaderElement: async () => null,
          extractContent: (html: string) => html,
          processContent: (html: string) => html,
        }),
      }));
      const applyAiMock = vi.fn(async () => ({
        title: "Rewritten Title",
        blocks: [{ kind: "paragraph", runs: [{ text: "Rewritten body." }] }],
        outcome: { status: "degraded", reason: "missingSummary" },
        requested: true,
        droppedMedia: false,
      }));
      vi.doMock("@/lib/ai/run", async (importOriginal) => {
        const actual = await importOriginal<typeof import("@/lib/ai/run")>();
        return { ...actual, applyAiToBlocks: applyAiMock };
      });
      handlers = await import("./index");

      let articleId = 0;
      client.writeTransaction((db) => {
        const user = db
          .insert(schema.users)
          .values({ id: "ai-degraded-reload", email: "ai-degraded-reload@example.com" })
          .returning({ id: schema.users.id })
          .get();
        const feed = db
          .insert(schema.feeds)
          .values({
            name: "Feed",
            userId: user.id,
            options: { ai_improve_writing: true, ai_summarize: true },
          })
          .returning({ id: schema.feeds.id })
          .get();
        const article = db
          .insert(schema.articles)
          .values({
            name: "Original",
            identifier: "https://example.com/degraded-reload",
            feedId: feed.id,
            plainText: "stale",
            contentHash: "pre-existing-hash",
            date: new Date(),
          })
          .returning({ id: schema.articles.id })
          .get();
        articleId = article.id;
      });

      const reloadHandler = handlers.getHandler("article.reload");
      const job = makeJob("article.reload", { articleId });

      await reloadHandler!(job);

      const reloaded = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, articleId))
        .get();
      expect(reloaded?.name).toBe("Rewritten Title");
      expect(logLines(job.id)).toContain("reloaded article content");
      expect(logLines(job.id).join("\n")).toContain("AI processing partially completed");
      expect(logLines(job.id).join("\n")).not.toContain("AI processing did not complete");

      vi.doUnmock("@/lib/ai/run");
    });

    it("nulls the content fingerprint when the AI stage dropped media, instead of leaving the stale one", async () => {
      // Task 7: reload normally leaves `contentHash` exactly as it was --
      // that is what makes a manual reload win over the next aggregation run
      // re-deriving the article. But a rewrite that dropped media is not the
      // best available version of this article, so leaving the old hash in
      // place would let a later aggregation run match the (unchanged) source,
      // skip, and leave the dropped media gone for good.
      vi.resetModules();
      vi.doMock("@/lib/aggregators/factory", () => ({
        createAggregator: () => ({
          fetchArticleContent: async () => "<p>Fresh from the source</p>",
          extractHeaderElement: async () => null,
          extractContent: (html: string) => html,
          processContent: (html: string) => html,
        }),
      }));
      const applyAiMock = vi.fn(async (input: { title: string; blocks: unknown[] }) => ({
        title: input.title,
        blocks: input.blocks,
        outcome: { status: "applied" },
        requested: true,
        droppedMedia: true,
      }));
      vi.doMock("@/lib/ai/run", async (importOriginal) => {
        const actual = await importOriginal<typeof import("@/lib/ai/run")>();
        return { ...actual, applyAiToBlocks: applyAiMock };
      });
      handlers = await import("./index");

      let articleId = 0;
      client.writeTransaction((db) => {
        const user = db
          .insert(schema.users)
          .values({ id: "ai-dropped-reload", email: "ai-dropped-reload@example.com" })
          .returning({ id: schema.users.id })
          .get();
        const feed = db
          .insert(schema.feeds)
          .values({ name: "Feed", userId: user.id, options: { ai_improve_writing: true } })
          .returning({ id: schema.feeds.id })
          .get();
        const article = db
          .insert(schema.articles)
          .values({
            name: "Original",
            identifier: "https://example.com/dropped-reload",
            feedId: feed.id,
            plainText: "stale",
            contentHash: "pre-existing-hash",
            date: new Date(),
          })
          .returning({ id: schema.articles.id })
          .get();
        articleId = article.id;
      });

      const reloadHandler = handlers.getHandler("article.reload");
      await reloadHandler!(makeJob("article.reload", { articleId }));

      const reloaded = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, articleId))
        .get();
      expect(reloaded?.contentHash).toBeNull();

      vi.doUnmock("@/lib/ai/run");
    });

    it("nulls the content fingerprint when the AI stage fails outright, instead of leaving the stale one", async () => {
      // Task 7 established the rule for `droppedMedia` above: a stored hash
      // means the row is current, and the hash is computed over the article
      // as *fetched from source* -- so leaving a stale hash in place while
      // writing the un-AI'd body lets the next aggregation run recompute the
      // same value over the (unchanged) source, match, and skip the row
      // forever. That reasoning applies just as much to an outright AI
      // failure: the freshly fetched, un-processed body is written below
      // (a deliberate choice, kept), but the old fingerprint must not survive
      // it, or a feed configured to translate/rewrite every article gets
      // permanently stuck serving the untranslated source for this one.
      vi.resetModules();
      vi.doMock("@/lib/aggregators/factory", () => ({
        createAggregator: () => ({
          fetchArticleContent: async () => "<p>Fresh from the source</p>",
          extractHeaderElement: async () => null,
          extractContent: (html: string) => html,
          processContent: (html: string) => html,
        }),
      }));
      const applyAiMock = vi.fn(async (input: { title: string; blocks: unknown[] }) => ({
        title: input.title,
        blocks: input.blocks,
        outcome: { status: "failed", reason: "providerError" },
        requested: true,
        droppedMedia: false,
      }));
      vi.doMock("@/lib/ai/run", async (importOriginal) => {
        const actual = await importOriginal<typeof import("@/lib/ai/run")>();
        return { ...actual, applyAiToBlocks: applyAiMock };
      });
      handlers = await import("./index");

      let articleId = 0;
      client.writeTransaction((db) => {
        const user = db
          .insert(schema.users)
          .values({ id: "ai-failed-reload", email: "ai-failed-reload@example.com" })
          .returning({ id: schema.users.id })
          .get();
        const feed = db
          .insert(schema.feeds)
          .values({ name: "Feed", userId: user.id, options: { ai_translate: true } })
          .returning({ id: schema.feeds.id })
          .get();
        const article = db
          .insert(schema.articles)
          .values({
            name: "Original",
            identifier: "https://example.com/failed-reload",
            feedId: feed.id,
            plainText: "stale",
            contentHash: "pre-existing-hash",
            date: new Date(),
          })
          .returning({ id: schema.articles.id })
          .get();
        articleId = article.id;
      });

      const reloadHandler = handlers.getHandler("article.reload");
      const job = makeJob("article.reload", { articleId });

      await expect(reloadHandler!(job)).rejects.toThrow(/AI processing did not complete/);

      const reloaded = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, articleId))
        .get();
      // The fresh, un-translated body is still written -- that half is
      // unchanged and deliberate.
      expect(reloaded?.plainText).toContain("Fresh from the source");
      // But the stale fingerprint must not survive: leaving it would make the
      // next aggregation run recompute the same hash over the unchanged
      // source, match, and skip this row forever.
      expect(reloaded?.contentHash).toBeNull();

      vi.doUnmock("@/lib/ai/run");
    });

    /**
     * Builds the fixture shared by the reload-happy-path tests: a mocked
     * aggregator whose `fetchArticleContent` succeeds, a user/feed/article
     * row, and a real `article.reload` job row. Factored out because both
     * the plain content-reload assertions below and the progress-reporting
     * test need the identical setup -- duplicating it would drift the two
     * apart the next time either changed.
     */
    async function seedReloadJob(): Promise<{
      job: ReturnType<typeof makeJob>;
      articleId: number;
      userId: string;
      fetchArticleContent: ReturnType<typeof vi.fn>;
    }> {
      vi.resetModules();
      const fetchArticleContent = vi.fn().mockResolvedValue("<p>Fresh from the source</p>");
      vi.doMock("@/lib/aggregators/factory", () => ({
        createAggregator: () => ({
          fetchArticleContent,
          extractHeaderElement: async () => null,
          extractContent: (html: string) => html,
          processContent: (html: string) => html,
        }),
      }));
      handlers = await import("./index");

      let articleId = 0;
      let userId = "";
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }
        userId = user!.id;

        const feed = db
          .insert(schema.feeds)
          .values({ name: "Feed", userId: user!.id })
          .returning({ id: schema.feeds.id })
          .get();

        const article = db
          .insert(schema.articles)
          .values({
            name: "Has Content",
            identifier: "https://example.com/art-1",
            feedId: feed.id,
            plainText: "",
            date: new Date(),
          })
          .returning({ id: schema.articles.id })
          .get();
        articleId = article.id;
      });

      const job = makeJob("article.reload", { articleId });
      return { job, articleId, userId, fetchArticleContent };
    }

    it("re-fetches the original page and logs after reloading article content", async () => {
      const { job, articleId, fetchArticleContent } = await seedReloadJob();

      const reloadHandler = handlers.getHandler("article.reload");
      await reloadHandler!(job);

      expect(fetchArticleContent).toHaveBeenCalledWith("https://example.com/art-1");

      const reloaded = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, articleId))
        .get();
      expect(reloaded?.plainText).toContain("Fresh from the source");
      expect(reloaded?.plainText).not.toContain("Stale, previously stored");

      const lines = logLines(job.id);
      expect(lines).toContain("reloaded article content");
    });

    it("sends the source's own title to the AI stage, not the title a previous AI run wrote", async () => {
      // The bug this pins was reported as "reloading a Reddit post only
      // translates the title": `articles.name` on a feed with AI on is the
      // model's own previous answer, so handing it back made a translate
      // request self-contradictory -- an already-German title beside an English
      // document, under "translate this to German".
      vi.resetModules();
      vi.doMock("@/lib/aggregators/factory", () => ({
        createAggregator: () => ({
          sourceTitle: "The post's own English title",
          fetchArticleContent: async () => "<p>Fresh from the source</p>",
          extractHeaderElement: async () => null,
          extractContent: (html: string) => html,
          processContent: (html: string) => html,
        }),
      }));
      handlers = await import("./index");

      const originalFetch = globalThis.fetch;
      let sent = "";
      globalThis.fetch = vi.fn().mockImplementation(async (_url: string, init: RequestInit) => {
        sent = String(init.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        title: "Der eigene Titel des Beitrags",
                        document: "Frisch von der Quelle",
                      }),
                    },
                  ],
                },
              },
            ],
          }),
        } as Response;
      });

      let articleId = 0;
      client.writeTransaction((db) => {
        const user = db
          .insert(schema.users)
          .values({ id: "source-title-user", email: "source-title@example.com" })
          .returning({ id: schema.users.id })
          .get();
        db.insert(schema.userSettings)
          .values({
            userId: user.id,
            activeAiProvider: "gemini",
            geminiEnabled: true,
            geminiApiKey: "test-key",
            aiMaxRetries: 0,
          })
          .run();

        const feed = db
          .insert(schema.feeds)
          .values({
            name: "Feed",
            userId: user.id,
            options: { ai_translate: true, ai_translate_language: "German" },
          })
          .returning({ id: schema.feeds.id })
          .get();

        const article = db
          .insert(schema.articles)
          .values({
            name: "Ein vom letzten Lauf übersetzter Titel",
            identifier: "https://example.com/art-1",
            feedId: feed.id,
            plainText: "stale",
            date: new Date(),
          })
          .returning({ id: schema.articles.id })
          .get();
        articleId = article.id;
      });

      const reloadHandler = handlers.getHandler("article.reload");
      const job = makeJob("article.reload", { articleId });

      try {
        await reloadHandler!(job);

        expect(sent).toContain("The post's own English title");
        expect(sent).not.toContain("Ein vom letzten Lauf übersetzter Titel");

        const reloaded = client
          .getDb()
          .select()
          .from(schema.articles)
          .where(eq(schema.articles.id, articleId))
          .get();
        expect(reloaded?.name).toBe("Der eigene Titel des Beitrags");
        expect(reloaded?.plainText).toContain("Frisch von der Quelle");
      } finally {
        globalThis.fetch = originalFetch;
      }
    });

    it("keeps the stored name when the aggregator cannot know the source's title", async () => {
      // The `FullWebsiteAggregator` family notes none -- a scraped page's
      // <title> is the site's headline plus its own branding -- so those feeds
      // keep behaving exactly as they did.
      vi.resetModules();
      vi.doMock("@/lib/aggregators/factory", () => ({
        createAggregator: () => ({
          sourceTitle: null,
          fetchArticleContent: async () => "<p>Fresh from the source</p>",
          extractHeaderElement: async () => null,
          extractContent: (html: string) => html,
          processContent: (html: string) => html,
        }),
      }));
      handlers = await import("./index");

      let articleId = 0;
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }

        const feed = db
          .insert(schema.feeds)
          .values({ name: "Feed", userId: user!.id })
          .returning({ id: schema.feeds.id })
          .get();

        const article = db
          .insert(schema.articles)
          .values({
            name: "The stored name",
            identifier: "https://example.com/art-1",
            feedId: feed.id,
            plainText: "stale",
            date: new Date(),
          })
          .returning({ id: schema.articles.id })
          .get();
        articleId = article.id;
      });

      const reloadHandler = handlers.getHandler("article.reload");
      await reloadHandler!(makeJob("article.reload", { articleId }));

      const reloaded = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, articleId))
        .get();
      expect(reloaded?.name).toBe("The stored name");
      expect(reloaded?.plainText).toContain("Fresh from the source");
    });

    it("picks up a title the source has changed, with AI off", async () => {
      vi.resetModules();
      vi.doMock("@/lib/aggregators/factory", () => ({
        createAggregator: () => ({
          sourceTitle: "The renamed post",
          fetchArticleContent: async () => "<p>Fresh from the source</p>",
          extractHeaderElement: async () => null,
          extractContent: (html: string) => html,
          processContent: (html: string) => html,
        }),
      }));
      handlers = await import("./index");

      let articleId = 0;
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }

        const feed = db
          .insert(schema.feeds)
          .values({ name: "Feed", userId: user!.id })
          .returning({ id: schema.feeds.id })
          .get();

        const article = db
          .insert(schema.articles)
          .values({
            name: "The name it had before",
            identifier: "https://example.com/art-1",
            feedId: feed.id,
            plainText: "stale",
            date: new Date(),
          })
          .returning({ id: schema.articles.id })
          .get();
        articleId = article.id;
      });

      const reloadHandler = handlers.getHandler("article.reload");
      await reloadHandler!(makeJob("article.reload", { articleId }));

      const reloaded = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, articleId))
        .get();
      expect(reloaded?.name).toBe("The renamed post");
    });

    it("reports progress while reloading and reaches 100 on success", async () => {
      const { job, articleId, userId } = await seedReloadJob();
      const { getJob } = await import("@/lib/jobs/queue");
      const { subscribeUserEvents } = await import("@/lib/api/events");
      const { handleReloadJob } = await import("./reload");

      expect(getJob(job.id)!.progress).toBe(0);

      // Asserting only the final stored value (100) would still pass if the
      // intermediate progress(job.id, 5|30|55|80) calls were deleted and
      // only the last one survived -- exactly the regression this test
      // exists to catch. Subscribing to the job's own SSE event stream (the
      // same mechanism `queue.progress()`'s dedupe-and-publish drives, see
      // `queue.test.ts`'s "job/run events" suite) observes every individual
      // call in order, not just where progress ends up.
      const heard: unknown[] = [];
      const unsubscribe = subscribeUserEvents(userId, (event) => heard.push(event));
      await handleReloadJob(job);
      unsubscribe();

      const progressSequence = heard
        .filter(
          (event): event is { type: "job"; payload: { jobId: number; progress: number } } =>
            typeof event === "object" &&
            event !== null &&
            (event as { type?: unknown }).type === "job" &&
            (event as { payload?: { jobId?: unknown } }).payload?.jobId === job.id,
        )
        .map((event) => event.payload.progress);
      expect(progressSequence).toEqual([5, 30, 55, 80, 100]);

      expect(getJob(job.id)!.progress).toBe(100);
      expect(articleId).toBeGreaterThan(0);
    });

    it("writes an error article and logs when the original page can no longer be fetched", async () => {
      vi.resetModules();
      vi.doMock("@/lib/aggregators/factory", () => ({
        createAggregator: () => ({
          fetchArticleContent: vi.fn().mockRejectedValue(new Error("HTTP 404 Not Found")),
          extractHeaderElement: async () => null,
          extractContent: (html: string) => html,
          processContent: (html: string) => html,
        }),
      }));
      handlers = await import("./index");

      let articleId = 0;
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }

        const feed = db
          .insert(schema.feeds)
          .values({ name: "Feed", userId: user!.id })
          .returning({ id: schema.feeds.id })
          .get();

        const article = db
          .insert(schema.articles)
          .values({
            name: "Has Content",
            identifier: "https://example.com/gone",
            feedId: feed.id,
            plainText: "stale",
            date: new Date(),
          })
          .returning({ id: schema.articles.id })
          .get();
        articleId = article.id;
      });

      const reloadHandler = handlers.getHandler("article.reload");
      const job = makeJob("article.reload", { articleId });

      await reloadHandler!(job);

      const reloaded = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, articleId))
        .get();
      expect(reloaded?.plainText).toContain("could not be reloaded");
      expect(reloaded?.plainText).toContain("HTTP 404 Not Found");

      const lines = logLines(job.id);
      expect(lines).toContain("failed to refetch original page: HTTP 404 Not Found");
      expect(lines).toContain("wrote error article after failed refetch");
    });
  });

  describe("aggregate", () => {
    it("parses the aggregator's processed content, not the raw fetched page", async () => {
      vi.resetModules();
      vi.doMock("@/lib/aggregators/factory", () => ({
        createAggregator: () => ({
          aggregate: async () => [
            {
              identifier: "https://example.com/article-1",
              name: "Article One",
              // A full-website aggregator (Tagesschau, Heise, ...) always
              // populates raw_content with the whole fetched page -- nav,
              // header, footer included -- while `content` is what
              // extractContent()/processContent() actually distilled from it.
              raw_content:
                "<html><body><nav>Hauptnavigation Untermenü einblenden</nav>" +
                "<article><p>Real article body.</p></article></body></html>",
              content: "<p>Real article body.</p>",
              date: new Date("2024-01-01"),
              author: "",
            },
          ],
        }),
      }));
      handlers = await import("./index");

      let userId = "";
      let feedId = 0;
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }
        userId = user!.id;

        const feed = db
          .insert(schema.feeds)
          .values({ name: "Test Feed", userId, aggregator: "full_website", enabled: true })
          .returning({ id: schema.feeds.id })
          .get();
        feedId = feed.id;
      });

      const aggregateHandler = handlers.getHandler("aggregate");
      expect(aggregateHandler).toBeDefined();

      await aggregateHandler!({
        id: 1,
        runId: null,
        userId: null,
        kind: "aggregate",
        payload: { feedId },
        status: "running",
        attempts: 1,
        maxAttempts: 3,
        priority: 0,
        runAt: new Date(),
        startedAt: new Date(),
        finishedAt: null,
        progress: 0,
        error: "",
        createdAt: new Date(),
      });

      const article = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.feedId, feedId))
        .get();
      expect(article).toBeDefined();
      expect(article!.plainText).toContain("Real article body");
      expect(article!.plainText).not.toContain("Hauptnavigation");
      expect(article!.plainText).not.toContain("Untermenü");
    });

    it("passes the feed owner's real user_settings row into the AI stage, not undefined", async () => {
      // This used to assert the row reached `aggregate()`'s third argument,
      // because that is how it got to the AI stage inside the pipeline. AI runs
      // here now and `aggregate()` takes no settings at all -- but the defect
      // the test exists for is the same one: handed `undefined`, the AI stage
      // returns early on its own "no userSettings" guard, so a feed's
      // summarize/translate options silently never run.
      vi.resetModules();
      // Rest args rather than named ones: this asserts against the second and
      // third argument without declaring parameters it never reads.
      const applyAiMock = vi.fn(async (...args: unknown[]) => {
        const input = args[0] as { title: string; blocks: unknown[] };
        return { title: input.title, blocks: input.blocks, outcome: { status: "applied" } };
      });
      vi.doMock("@/lib/ai/run", async (importOriginal) => {
        const actual = await importOriginal<typeof import("@/lib/ai/run")>();
        return { ...actual, applyAiToBlocks: applyAiMock };
      });
      // `vi.doMock` rather than the hoisted mock: an earlier test in this file
      // doMocks the factory and never unmocks it, so `vi.mocked()` no longer
      // finds a spy here.
      vi.doMock("@/lib/aggregators/factory", () => ({
        createAggregator: () => ({
          aggregate: async () => [
            {
              name: "A",
              identifier: "https://example.com/a",
              raw_content: "",
              content: "<p>Body.</p>",
              date: new Date("2026-01-01T00:00:00.000Z"),
            },
          ],
        }),
      }));
      handlers = await import("./index");

      let feedId = 0;
      client.writeTransaction((db) => {
        db.insert(schema.users).values({ id: "ai-user", email: "ai@example.com" }).run();
        db.insert(schema.userSettings)
          .values({ userId: "ai-user", activeAiProvider: "openai", openaiEnabled: true })
          .run();

        feedId = db
          .insert(schema.feeds)
          .values({
            name: "Test Feed",
            userId: "ai-user",
            aggregator: "full_website",
            enabled: true,
            options: { ai_summarize: true },
          })
          .returning({ id: schema.feeds.id })
          .get().id;
      });

      const aggregateHandler = handlers.getHandler("aggregate");
      await aggregateHandler!(makeJob("aggregate", { feedId }));

      expect(applyAiMock).toHaveBeenCalledTimes(1);
      const [, optionsArg, settingsArg] = applyAiMock.mock.calls[0]!;
      expect(optionsArg).toMatchObject({ ai_summarize: true });
      expect(settingsArg).toMatchObject({ userId: "ai-user", activeAiProvider: "openai" });

      vi.doUnmock("@/lib/ai/run");
    });

    it("passes today's already-collected article count as collectedToday, not always 0", async () => {
      vi.resetModules();
      const aggregateMock = vi.fn().mockResolvedValue([]);
      vi.doMock("@/lib/aggregators/factory", () => ({
        createAggregator: () => ({ aggregate: aggregateMock }),
      }));
      handlers = await import("./index");

      let feedId = 0;
      client.writeTransaction((db) => {
        db.insert(schema.users).values({ id: "pacing-user", email: "pacing@example.com" }).run();
        const feed = db
          .insert(schema.feeds)
          .values({
            name: "Test Feed",
            userId: "pacing-user",
            aggregator: "full_website",
            enabled: true,
          })
          .returning({ id: schema.feeds.id })
          .get();
        feedId = feed.id;

        // Two articles already collected earlier today for this feed, one
        // yesterday (must not count), and one for a different feed (must not
        // count either).
        const otherFeed = db
          .insert(schema.feeds)
          .values({ name: "Other Feed", userId: "pacing-user", enabled: true })
          .returning({ id: schema.feeds.id })
          .get();

        db.insert(schema.articles)
          .values([
            { name: "A", identifier: "a1", feedId, date: new Date() },
            { name: "B", identifier: "a2", feedId, date: new Date() },
          ])
          .run();
        const yesterday = db
          .insert(schema.articles)
          .values({ name: "C", identifier: "a3", feedId, date: new Date() })
          .returning({ id: schema.articles.id })
          .get();
        db.run(
          sql`UPDATE articles SET created_at = ${Math.floor(Date.now() / 1000) - 90_000} WHERE id = ${yesterday.id}`,
        );
        db.insert(schema.articles)
          .values({ name: "D", identifier: "a4", feedId: otherFeed.id, date: new Date() })
          .run();
      });

      const aggregateHandler = handlers.getHandler("aggregate");
      const job = makeJob("aggregate", { feedId });
      await aggregateHandler!(job);

      expect(aggregateMock).toHaveBeenCalledTimes(1);
      const [, collectedTodayArg] = aggregateMock.mock.calls[0]!;
      expect(collectedTodayArg).toBe(2);
    });
  });

  describe("reload", () => {
    it("re-runs the aggregator's extraction on the freshly re-fetched page, not the raw page verbatim", async () => {
      vi.resetModules();
      const freshPage =
        "<html><body><nav>Hauptnavigation Untermenü einblenden</nav>" +
        "<article><p>Real article body.</p></article></body></html>";
      vi.doMock("@/lib/aggregators/factory", () => ({
        createAggregator: () => ({
          fetchArticleContent: vi.fn().mockResolvedValue(freshPage),
          // A stand-in for TagesschauAggregator's own extractContent/processContent:
          // strips everything outside <article>, mirroring what the real
          // pipeline distills from a full page fetch.
          extractHeaderElement: async () => null,
          extractContent: (html: string) => {
            const match = html.match(/<article>([\s\S]*)<\/article>/);
            return match ? match[1] : "";
          },
          processContent: (html: string) => html,
        }),
      }));
      handlers = await import("./index");

      let userId = "";
      let feedId = 0;
      let articleId = 0;
      client.writeTransaction((db) => {
        let user = db.select().from(schema.users).limit(1).get();
        if (!user) {
          db.insert(schema.users).values({ id: "user1", email: "user1@example.com" }).run();
          user = db.select().from(schema.users).limit(1).get();
        }
        userId = user!.id;

        const feed = db
          .insert(schema.feeds)
          .values({ name: "Test Feed", userId, aggregator: "full_website", enabled: true })
          .returning({ id: schema.feeds.id })
          .get();
        feedId = feed.id;

        const article = db
          .insert(schema.articles)
          .values({
            name: "Article One",
            identifier: "https://example.com/article-1",
            feedId,
            date: new Date("2024-01-01"),
            // Stale on purpose: reload must not re-parse this, only a freshly
            // re-fetched page.
          })
          .returning({ id: schema.articles.id })
          .get();
        articleId = article.id;
      });

      const reloadHandler = handlers.getHandler("article.reload");
      expect(reloadHandler).toBeDefined();

      await reloadHandler!({
        id: 1,
        runId: null,
        userId: null,
        kind: "article.reload",
        payload: { articleId },
        status: "running",
        attempts: 1,
        maxAttempts: 3,
        priority: 0,
        runAt: new Date(),
        startedAt: new Date(),
        finishedAt: null,
        progress: 0,
        error: "",
        createdAt: new Date(),
      });

      const article = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, articleId))
        .get();
      expect(article!.plainText).toContain("Real article body");
      expect(article!.plainText).not.toContain("Stale body");
      expect(article!.plainText).not.toContain("Hauptnavigation");
      expect(article!.plainText).not.toContain("Untermenü");
    });
  });

  describe("reload credential and AI-option wiring", () => {
    it("resolves the feed owner's stored credentials before creating the aggregator", async () => {
      vi.resetModules();
      const createAggregatorMock = vi.fn((_feed: { options?: Record<string, unknown> }) => ({
        fetchArticleContent: vi.fn().mockResolvedValue("<p>Fresh from source</p>"),
        extractHeaderElement: async () => null,
        extractContent: (html: string) => html,
        processContent: (html: string) => html,
      }));
      vi.doMock("@/lib/aggregators/factory", () => ({
        createAggregator: createAggregatorMock,
      }));
      handlers = await import("./index");

      let feedId = 0;
      let articleId = 0;
      client.writeTransaction((db) => {
        db.insert(schema.users).values({ id: "yt-user", email: "yt@example.com" }).run();
        db.insert(schema.userSettings)
          .values({ userId: "yt-user", youtubeEnabled: true, youtubeApiKey: "yt-secret-key" })
          .run();

        const feed = db
          .insert(schema.feeds)
          .values({ name: "YT Feed", userId: "yt-user", aggregator: "youtube" })
          .returning({ id: schema.feeds.id })
          .get();
        feedId = feed.id;

        const article = db
          .insert(schema.articles)
          .values({
            name: "Video",
            identifier: "https://www.youtube.com/watch?v=abc123",
            feedId,
            date: new Date(),
          })
          .returning({ id: schema.articles.id })
          .get();
        articleId = article.id;
      });

      const reloadHandler = handlers.getHandler("article.reload");
      const job = makeJob("article.reload", { articleId });
      await reloadHandler!(job);

      expect(createAggregatorMock).toHaveBeenCalledTimes(1);
      const passedFeed = createAggregatorMock.mock.calls[0]![0];
      expect(passedFeed.options).toMatchObject({ youtube_api_key: "yt-secret-key" });
    });

    it("re-applies the feed's AI options (e.g. translation) to the freshly reloaded content", async () => {
      vi.resetModules();
      // The AI stage takes and returns a block tree now, not HTML -- so what
      // this asserts it was handed is `blocks`, and the fake answers in kind.
      let blocksSeenByAi: unknown[] = [];
      const applyAiMock = vi.fn(
        async (
          input: { title: string; blocks: unknown[] },
          _options?: Record<string, unknown> | null,
          _userSettings?: Record<string, unknown>,
        ) => {
          blocksSeenByAi = input.blocks;
          return {
            title: "Translated Title",
            blocks: [
              {
                kind: "paragraph",
                runs: [
                  {
                    text: "Translated content",
                    bold: false,
                    italic: false,
                    code: false,
                    strikethrough: false,
                    link: "",
                  },
                ],
              },
            ],
            outcome: { status: "applied" },
          };
        },
      );
      vi.doMock("@/lib/ai/run", async (importOriginal) => {
        const actual = await importOriginal<typeof import("@/lib/ai/run")>();
        return { ...actual, applyAiToBlocks: applyAiMock };
      });
      vi.doMock("@/lib/aggregators/factory", () => ({
        createAggregator: () => ({
          fetchArticleContent: vi.fn().mockResolvedValue("<p>Fresh from source</p>"),
          extractHeaderElement: async () => null,
          extractContent: (html: string) => html,
          processContent: (html: string) => html,
        }),
      }));
      handlers = await import("./index");

      let feedId = 0;
      let articleId = 0;
      client.writeTransaction((db) => {
        db.insert(schema.users).values({ id: "ai-user", email: "ai@example.com" }).run();
        db.insert(schema.userSettings)
          .values({
            userId: "ai-user",
            activeAiProvider: "openai",
            openaiEnabled: true,
            openaiApiKey: "sk-test",
          })
          .run();

        const feed = db
          .insert(schema.feeds)
          .values({
            name: "Feed",
            userId: "ai-user",
            options: { ai_translate: true, ai_translate_language: "German" },
          })
          .returning({ id: schema.feeds.id })
          .get();
        feedId = feed.id;

        const article = db
          .insert(schema.articles)
          .values({
            name: "Original Title",
            identifier: "https://example.com/art-1",
            feedId,
            date: new Date(),
          })
          .returning({ id: schema.articles.id })
          .get();
        articleId = article.id;
      });

      const reloadHandler = handlers.getHandler("article.reload");
      const job = makeJob("article.reload", { articleId });
      await reloadHandler!(job);

      expect(applyAiMock).toHaveBeenCalledTimes(1);
      const [, optionsArg, settingsArg] = applyAiMock.mock.calls[0]!;
      // Parsed from the freshly fetched page, and parsed *before* AI ran --
      // which is the whole reason the stage moved here.
      expect(blocksSeenByAi).toEqual([
        { kind: "paragraph", runs: [expect.objectContaining({ text: "Fresh from source" })] },
      ]);
      expect(optionsArg).toMatchObject({ ai_translate: true });
      expect(settingsArg).toMatchObject({ userId: "ai-user", activeAiProvider: "openai" });

      const reloaded = client
        .getDb()
        .select()
        .from(schema.articles)
        .where(eq(schema.articles.id, articleId))
        .get();
      expect(reloaded?.name).toBe("Translated Title");
      expect(reloaded?.plainText).toContain("Translated content");
    });
  });

  /**
   * Task 5 (2026-09-03 pipeline review 3): aggregate.ts wrote the article
   * row, then `writeBlocks()`, then `contentHash` as three separate
   * top-level `writeTransaction()` calls with awaits between them, and
   * reload.ts did the same work in the *opposite* order (blocks then row).
   * All three writes now happen in one `writeTransaction()` in both
   * handlers. The characterisation tests below pin what each handler stores
   * for a normal, successful write -- unchanged by the restructuring -- and
   * the "rolls back" tests pin the actual behaviour change: a failure
   * partway through the write can no longer leave a half-written row behind
   * (a real row with zero blocks and a null/stale contentHash), because
   * there is only one transaction left to fail out of.
   */
  describe("Task 5 (2026-09-03 pipeline review 3): one article write, one transaction", () => {
    function seedT5Feed(userId: string): number {
      let feedId = 0;
      client.writeTransaction((db) => {
        db.insert(schema.users)
          .values({ id: userId, email: `${userId}@example.com` })
          .run();
        feedId = db
          .insert(schema.feeds)
          .values({ name: "T5 Feed", userId, enabled: true })
          .returning({ id: schema.feeds.id })
          .get().id;
      });
      return feedId;
    }

    describe("aggregate", () => {
      it("characterises what a fresh article stores: row fields, block tree, and a non-null contentHash", async () => {
        vi.resetModules();
        const rawArticles = [
          {
            name: "Atomic Article",
            identifier: "https://example.com/atomic",
            raw_content: "<p>Body text.</p>",
            content: "<p>Body text.</p>",
            date: new Date("2026-01-01T00:00:00.000Z"),
          },
        ];
        // Registered directly with its own `vi.fn()`-free factory, rather
        // than reaching for the file's hoisted `vi.mock("@/lib/aggregators/
        // factory", ...)` via `vi.mocked(...)`: several earlier tests in
        // this file leave their own `vi.doMock` of that specifier in place
        // (no matching `vi.doUnmock`), which shadows the hoisted mock for
        // every test after them regardless of `vi.resetModules()` --
        // `vi.doMock` registrations are not cleared by resetting the module
        // cache. Registering our own here, last, wins over whatever earlier
        // test left standing.
        vi.doMock("@/lib/aggregators/factory", () => ({
          createAggregator: () => ({ aggregate: async () => rawArticles }),
        }));
        // Defensive, for the same reason as the reload characterisation test
        // below: an earlier test in this file may leave "@/lib/ai/run"
        // doMock'd (e.g. to a translated-title stub) with no matching
        // `vi.doUnmock` of its own, and that registration outlives
        // `vi.resetModules()`. Un-mocking it here guarantees this test runs
        // the real `applyAiToBlocks()` regardless of file order.
        vi.doUnmock("@/lib/ai/run");
        handlers = await import("./index");

        const feedId = seedT5Feed("t5-agg-fresh");

        try {
          const aggregateHandler = handlers.getHandler("aggregate");
          await aggregateHandler!(makeJob("aggregate", { feedId }));

          const row = client
            .getDb()
            .select()
            .from(schema.articles)
            .where(eq(schema.articles.feedId, feedId))
            .get();
          expect(row).toBeDefined();
          expect(row!.name).toBe("Atomic Article");
          expect(row!.plainText).toContain("Body text.");
          expect(row!.identifier).toBe("https://example.com/atomic");
          // A stored hash means "row and blocks both current" -- the whole
          // point of the invariant the merged transaction now enforces
          // automatically. See schema/articles.ts's contentHash comment.
          expect(row!.contentHash).not.toBeNull();

          const blocks = client
            .getDb()
            .select()
            .from(schema.articleBlocks)
            .where(eq(schema.articleBlocks.articleId, row!.id))
            .all();
          expect(blocks.length).toBeGreaterThan(0);
        } finally {
          vi.doUnmock("@/lib/aggregators/factory");
        }
      });

      it("rolls back the article row too when the block write fails inside the merged transaction", async () => {
        vi.resetModules();
        const rawArticles = [
          {
            name: "Doomed Article",
            identifier: "https://example.com/doomed",
            raw_content: "",
            content: "<p>Body.</p>",
            date: new Date("2026-01-01T00:00:00.000Z"),
          },
        ];
        vi.doMock("@/lib/aggregators/factory", () => ({
          createAggregator: () => ({ aggregate: async () => rawArticles }),
        }));
        const applyAiMock = vi.fn(async (input: { title: string; blocks: unknown[] }) => ({
          title: input.title,
          // An unrecognized block `kind`: rowForNode()'s exhaustive switch
          // (storage.ts) throws a TypeError for it. This stands in for a
          // failure partway through the block write, without needing to
          // fake a driver error -- the point is to prove the *article row*
          // insert rolls back with it, now that both live in one
          // writeTransaction. Before this task, the row insert already ran
          // (and committed) in its own transaction before the separate
          // block-write transaction ever opened, so this same failure used
          // to leave a real row behind with zero blocks and a null
          // contentHash.
          blocks: [{ kind: "not-a-real-block" }],
          outcome: { status: "applied" },
        }));
        vi.doMock("@/lib/ai/run", async (importOriginal) => {
          const actual = await importOriginal<typeof import("@/lib/ai/run")>();
          return { ...actual, applyAiToBlocks: applyAiMock };
        });
        handlers = await import("./index");

        const feedId = seedT5Feed("t5-agg-doomed");

        try {
          const aggregateHandler = handlers.getHandler("aggregate");
          await expect(aggregateHandler!(makeJob("aggregate", { feedId }))).rejects.toThrow(
            /not a block/,
          );

          const rows = client
            .getDb()
            .select()
            .from(schema.articles)
            .where(eq(schema.articles.feedId, feedId))
            .all();
          // The whole write rolled back: no half-written row with zero
          // blocks and a null contentHash left behind for a later run to
          // find.
          expect(rows).toEqual([]);
        } finally {
          vi.doUnmock("@/lib/aggregators/factory");
          vi.doUnmock("@/lib/ai/run");
        }
      });
    });

    describe("reload", () => {
      function seedT5Article(userId: string): { feedId: number; articleId: number } {
        let feedId = 0;
        let articleId = 0;
        client.writeTransaction((db) => {
          db.insert(schema.users)
            .values({ id: userId, email: `${userId}@example.com` })
            .run();
          feedId = db
            .insert(schema.feeds)
            .values({ name: "T5 Reload Feed", userId })
            .returning({ id: schema.feeds.id })
            .get().id;
          articleId = db
            .insert(schema.articles)
            .values({
              name: "Original",
              identifier: "https://example.com/orig",
              feedId,
              plainText: "original body",
              date: new Date(),
            })
            .returning({ id: schema.articles.id })
            .get().id;
        });
        return { feedId, articleId };
      }

      it("characterises what a successful reload stores: row fields, block tree, contentHash left untouched", async () => {
        vi.resetModules();
        vi.doMock("@/lib/aggregators/factory", () => ({
          createAggregator: () => ({
            fetchArticleContent: vi.fn().mockResolvedValue("<p>Fresh from source</p>"),
            extractHeaderElement: async () => null,
            extractContent: (html: string) => html,
            processContent: (html: string) => html,
          }),
        }));
        // No `vi.doMock("@/lib/ai/run", ...)` here -- but an earlier test in
        // this file may have left one registered without a matching
        // `vi.doUnmock` (that is exactly the bug that made this test flaky
        // when the whole file ran together: a previous test's mock, never
        // torn down because that test failed before reaching its own
        // cleanup, made this test see "not-a-real-block" too). Un-mocking it
        // here first, defensively, guarantees the real implementation runs
        // regardless of what an earlier, unrelated test left behind.
        vi.doUnmock("@/lib/ai/run");
        handlers = await import("./index");

        const { articleId } = seedT5Article("t5-reload-fresh");

        try {
          // Give the row a non-null contentHash first, matching a normal
          // aggregated article, so this test can assert the reload leaves it
          // exactly as-is (see reload.ts's "contentHash is deliberately not
          // written here").
          client.writeTransaction((db) => {
            db.update(schema.articles)
              .set({ contentHash: "pre-existing-hash" })
              .where(eq(schema.articles.id, articleId))
              .run();
          });

          const reloadHandler = handlers.getHandler("article.reload");
          await reloadHandler!(makeJob("article.reload", { articleId }));

          const row = client
            .getDb()
            .select()
            .from(schema.articles)
            .where(eq(schema.articles.id, articleId))
            .get();
          expect(row!.plainText).toContain("Fresh from source");
          expect(row!.contentHash).toBe("pre-existing-hash");

          const blocks = client
            .getDb()
            .select()
            .from(schema.articleBlocks)
            .where(eq(schema.articleBlocks.articleId, articleId))
            .all();
          expect(blocks.length).toBeGreaterThan(0);
        } finally {
          vi.doUnmock("@/lib/aggregators/factory");
        }
      });

      /**
       * **Honesty note, added on review: this test does not discriminate
       * old reload.ts from the merged version, and it is not a durability
       * pin the way the aggregate-side "rolls back" test above is.**
       *
       * The aggregate-side test (and the `SQL_VARIABLE_BATCH_SIZE` read/write
       * chunking test in `storage.test.ts`) were both confirmed, via
       * `git stash` of the source changes with the test kept, to *fail*
       * against the pre-Task-5 code and pass only after the merge -- real
       * before/after pins. This one was checked the same way and it *passes
       * against the pre-Task-5 reload.ts too*: that code's order was
       * blocks-then-row, so injecting the failure in the block write (an
       * unrecognized block `kind`, below) throws and rolls back before old
       * reload's separate row-update transaction ever opens -- the row is
       * left untouched in both the old code and the new code, for different
       * reasons. A discriminating test would instead need to fail *after*
       * the block write commits and *during* the row write -- which the old
       * code ran as two independent transactions and the new code runs as
       * one -- but nothing in this schema gives a legitimately-shaped
       * aggregator/AI answer a way to make the row `UPDATE` itself throw
       * (no CHECK constraint on `name`/`plainText`/`updatedAt` a real value
       * can trip), and forcing it with a driver-level spy on `tx.update`
       * would violate this repo's no-driver-mocks testing convention. So this
       * test is kept as a forward-looking guard only: it pins that a block
       * write failure and a row write happen together in one transaction
       * today, and it will catch a future change that re-splits them in a
       * way where a block-write failure stops rolling back the row -- but a
       * green run here must not be read as proof of the specific old-reload
       * defect the way the aggregate-side test is.
       */
      it("keeps the row and block writes in one transaction (does not discriminate old reload.ts -- see comment)", async () => {
        vi.resetModules();
        vi.doMock("@/lib/aggregators/factory", () => ({
          createAggregator: () => ({
            fetchArticleContent: vi.fn().mockResolvedValue("<p>Fresh from source</p>"),
            extractHeaderElement: async () => null,
            extractContent: (html: string) => html,
            processContent: (html: string) => html,
          }),
        }));
        const applyAiMock = vi.fn(async (input: { title: string; blocks: unknown[] }) => ({
          title: input.title,
          blocks: [{ kind: "not-a-real-block" }],
          outcome: { status: "applied" },
        }));
        vi.doMock("@/lib/ai/run", async (importOriginal) => {
          const actual = await importOriginal<typeof import("@/lib/ai/run")>();
          return { ...actual, applyAiToBlocks: applyAiMock };
        });
        handlers = await import("./index");

        const { articleId } = seedT5Article("t5-reload-doomed");

        try {
          const reloadHandler = handlers.getHandler("article.reload");
          await expect(reloadHandler!(makeJob("article.reload", { articleId }))).rejects.toThrow(
            /not a block/,
          );

          const row = client
            .getDb()
            .select()
            .from(schema.articles)
            .where(eq(schema.articles.id, articleId))
            .get();
          // The row still holds its pre-reload content, not the
          // half-applied AI answer. True in both the old and new code for
          // this particular injected failure (see the doc comment above) --
          // still worth pinning, because a future change that reaches the
          // row write before failing would break it.
          expect(row!.name).toBe("Original");
          expect(row!.plainText).toBe("original body");
        } finally {
          vi.doUnmock("@/lib/aggregators/factory");
          vi.doUnmock("@/lib/ai/run");
        }
      });
    });
  });
});
