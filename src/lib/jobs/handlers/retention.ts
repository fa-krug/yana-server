import { and, count, eq, inArray, isNull, lte, ne, notExists, or } from "drizzle-orm";

import { sweepUnreferencedImages } from "@/lib/aggregators/images/store";
import { getDb, writeTransaction } from "@/lib/db/client";
import {
  articleTombstones,
  articles,
  feeds,
  jobLogs,
  jobs,
  runs,
  userSettings,
  type Job,
} from "@/lib/db/schema";
import { JobCancelledError } from "../errors";
import { TERMINAL_JOB_STATUSES, appendLogLine, isCancelRequested } from "../queue";

/**
 * Tombstones themselves can't usefully outlive the window a sync cursor can
 * still trust (src/lib/api/sync.ts's cursor-expiry check) -- see the client
 * API design doc, sync section.
 *
 * Exported so `sync.ts`'s `cursorExpired()` can compare a cursor against the
 * real prune horizon instead of hand-copying this number: a duplicated
 * literal is a number two files can silently disagree about the moment
 * either one changes.
 */
export const RETENTION_TOMBSTONE_DAYS = 90;

/**
 * How long a finished job (and its log lines) stays visible on `/jobs` before
 * this job deletes it. Without a horizon `jobs` and `job_logs` only ever grow:
 * every feed writes a job row plus roughly one log line per article on every
 * aggregation, and every database access is synchronous on the one process
 * that also answers HTTP, so a bloated table is paid for in blocked requests
 * (`/health` included), not just disk.
 *
 * Must stay well above one day: `scheduler.ts` decides whether to enqueue
 * today's `retention` job by looking for one created in the last 24 hours, so
 * a horizon shorter than that would prune the very row that check reads.
 */
export const RETENTION_JOB_DAYS = 7;

/**
 * Rows per `writeTransaction()` when pruning job history. The first run
 * against a long-lived instance has months of rows to remove; one transaction
 * for all of them would hold the write lock (and, the driver being
 * synchronous, the event loop) for as long as that takes. Each `jobs` row
 * also takes its log lines with it through the cascade, so a batch deletes
 * several times this many rows in total -- sized for that, not for `jobs`
 * alone. Exported for the tests, which need more than one batch of rows.
 */
export const JOB_PRUNE_BATCH_SIZE = 1000;

/** Lets queued I/O (an HTTP request, a health check) run between batches. */
function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Deletes terminal jobs whose `finishedAt` (`createdAt` for a row that has
 * none) is past `cutoff`, then terminal runs past `cutoff` that no job refers
 * to any more. Batched, yielding between batches and checking for
 * cancellation before each one.
 *
 * Only `TERMINAL_JOB_STATUSES` are touched. A `running`/`cancelling` row is
 * still being written to by a worker loop (why `deleteJobs()`,
 * `@/lib/jobs/actions`, refuses those too), and a `pending` one is work
 * nobody asked to drop. `currentJobId` is excluded explicitly as well, even
 * though the running retention job is never terminal while it runs.
 *
 * `job_logs.job_id` is `ON DELETE CASCADE` and `getDb()` sets
 * `foreign_keys = ON`, so deleting a job removes its log lines in the same
 * statement; nothing deletes them separately. Run counters need no
 * adjustment: a terminal job already counted towards its run's
 * `completedJobs`/`failedJobs` (see `deleteJobs()`'s doc comment).
 *
 * Runs go second, and only once no job row points at them. `jobs.run_id` is
 * `ON DELETE SET NULL`, so deleting a run that still had jobs would quietly
 * detach them rather than fail; requiring none left avoids that. A run is
 * marked finished when its last job finishes, so a run past `cutoff` has
 * normally just had every job pruned above.
 */
async function pruneJobHistory(
  currentJobId: number,
  cutoff: Date,
): Promise<{ jobs: number; logLines: number; runs: number }> {
  const totals = { jobs: 0, logLines: 0, runs: 0 };

  for (;;) {
    if (isCancelRequested(currentJobId)) throw new JobCancelledError();

    const batch = writeTransaction((tx) => {
      const ids = tx
        .select({ id: jobs.id })
        .from(jobs)
        .where(
          and(
            inArray(jobs.status, TERMINAL_JOB_STATUSES),
            ne(jobs.id, currentJobId),
            or(
              lte(jobs.finishedAt, cutoff),
              and(isNull(jobs.finishedAt), lte(jobs.createdAt, cutoff)),
            ),
          ),
        )
        .limit(JOB_PRUNE_BATCH_SIZE)
        .all()
        .map((row) => row.id);
      if (ids.length === 0) return { jobs: 0, logLines: 0 };

      // Counted only for the summary line: the cascade does the deleting,
      // and `changes` below counts `jobs` rows, never cascaded ones.
      const logLines =
        tx.select({ n: count() }).from(jobLogs).where(inArray(jobLogs.jobId, ids)).get()?.n ?? 0;
      const deleted = tx.delete(jobs).where(inArray(jobs.id, ids)).run().changes;
      return { jobs: deleted, logLines };
    });

    totals.jobs += batch.jobs;
    totals.logLines += batch.logLines;
    if (batch.jobs < JOB_PRUNE_BATCH_SIZE) break;
    await yieldToEventLoop();
  }

  for (;;) {
    if (isCancelRequested(currentJobId)) throw new JobCancelledError();

    const deleted = writeTransaction((tx) => {
      const ids = tx
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            inArray(runs.status, ["completed", "failed"]),
            lte(runs.finishedAt, cutoff),
            notExists(tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.runId, runs.id))),
          ),
        )
        .limit(JOB_PRUNE_BATCH_SIZE)
        .all()
        .map((row) => row.id);
      if (ids.length === 0) return 0;
      return tx.delete(runs).where(inArray(runs.id, ids)).run().changes;
    });

    totals.runs += deleted;
    if (deleted < JOB_PRUNE_BATCH_SIZE) break;
    await yieldToEventLoop();
  }

  return totals;
}

/**
 * Deletes every unstarred article past `cutoff` among `feedIds`, writing a
 * tombstone for each one first, in the same transaction as the delete. Every
 * hard-delete path on `articles` must follow this shape: a client that missed
 * the delete (offline, or synced before it happened) has to be told the
 * article is gone, and the tombstone is the only record of that once the row
 * itself is removed.
 */
function deleteWithTombstones(
  tx: ReturnType<typeof getDb>,
  userId: string,
  feedIds: number[],
  cutoff: Date,
): number {
  const doomed = tx
    .select({ id: articles.id })
    .from(articles)
    .where(
      and(
        inArray(articles.feedId, feedIds),
        eq(articles.starred, false),
        lte(articles.createdAt, cutoff),
      ),
    )
    .all();

  if (doomed.length === 0) return 0;

  const doomedIds = doomed.map((a) => a.id);

  tx.insert(articleTombstones)
    .values(doomedIds.map((articleId) => ({ articleId, userId })))
    .run();

  tx.delete(articles).where(inArray(articles.id, doomedIds)).run();

  return doomedIds.length;
}

export async function handleRetentionJob(job: Job): Promise<void> {
  const db = getDb();
  const settingsList = db.select().from(userSettings).all();

  const defaultRetentionDays = 60;

  if (settingsList.length === 0) {
    // No per-user settings rows exist (a database with no users at all --
    // unreachable in practice, since the startup bootstrap always creates
    // one via ensureAdminExists()). There is no owner to attribute a
    // tombstone to, so nothing is deleted: writing an unattributed
    // tombstone isn't an option, and deleting without one would silently
    // reintroduce the pre-tombstone hazard this task closes.
  } else {
    for (const settings of settingsList) {
      if (isCancelRequested(job.id)) {
        throw new JobCancelledError();
      }

      const retentionDays = settings.articleRetentionDays ?? defaultRetentionDays;
      const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60_000);

      const userFeeds = db
        .select({ id: feeds.id })
        .from(feeds)
        .where(eq(feeds.userId, settings.userId))
        .all();

      const feedIds = userFeeds.map((f) => f.id);
      if (feedIds.length === 0) continue;

      const removed = writeTransaction((tx) =>
        deleteWithTombstones(tx, settings.userId, feedIds, cutoff),
      );
      if (removed > 0) {
        appendLogLine(
          job.id,
          "stdout",
          `user ${settings.userId}: removed ${removed} expired articles`,
        );
      }
    }
  }

  // Prune tombstones a sync cursor could no longer trust anyway.
  const tombstoneCutoff = new Date(Date.now() - RETENTION_TOMBSTONE_DAYS * 24 * 60 * 60_000);
  const pruned = writeTransaction((tx) => {
    const result = tx
      .delete(articleTombstones)
      .where(lte(articleTombstones.deletedAt, tombstoneCutoff))
      .run();
    return result.changes;
  });
  appendLogLine(job.id, "stdout", `pruned ${pruned} expired tombstones`);

  const jobCutoff = new Date(Date.now() - RETENTION_JOB_DAYS * 24 * 60 * 60_000);
  const history = await pruneJobHistory(job.id, jobCutoff);
  appendLogLine(
    job.id,
    "stdout",
    `pruned ${history.jobs} finished jobs (${history.logLines} log lines) and ${history.runs} runs`,
  );

  // Mark-and-sweep GC for the content-addressed, refcount-free image store.
  // Runs last and once per retention run (not per user): article images are
  // shared across users, so "orphaned" only has a whole-instance answer, and
  // this cleans up exactly what the article deletions above just orphaned.
  // See sweepUnreferencedImages()'s doc comment for the reference roots and
  // the two-encodings trap it guards against.
  const { sweptImages } = await sweepUnreferencedImages();
  appendLogLine(job.id, "stdout", `swept ${sweptImages} unreferenced images`);
}
