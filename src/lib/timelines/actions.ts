"use server";

import { and, eq, inArray, max, ne, sql } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { revalidatePath } from "next/cache";
import type { ZodError } from "zod";

import { currentUserId } from "@/lib/auth/session";
import { writeTransaction } from "@/lib/db/client";
import type * as schema from "@/lib/db/schema";
import { tags, timelines, timelineTags } from "@/lib/db/schema";

import { timelineSchema } from "./fields";
import type {
  CreateTimelineResult,
  DeleteTimelinesResult,
  TimelinesKey,
  TimelinesResult,
} from "./result";

type Tx = BetterSQLite3Database<typeof schema>;

/** "Pick a tag" is the one invalid form worth naming; the rest is `saveFailed`. */
function invalidKey(error: ZodError): TimelinesKey {
  const noTags = error.issues.some(
    (issue) => issue.path[0] === "tagIds" && issue.code === "too_small",
  );
  return noTags ? "tagRequired" : "saveFailed";
}

/**
 * The checks create and update share. Inside the caller's transaction, so a
 * tag deleted in another window cannot disappear between the check and the
 * insert.
 */
function rejectionFor(
  tx: Tx,
  userId: string,
  { name, tagIds }: { name: string; tagIds: number[] },
  exceptId?: number,
): TimelinesKey | null {
  const clash = tx
    .select({ id: timelines.id })
    .from(timelines)
    .where(
      and(
        eq(timelines.userId, userId),
        sql`lower(${timelines.name}) = lower(${name})`,
        exceptId === undefined ? undefined : ne(timelines.id, exceptId),
      ),
    )
    .get();
  if (clash) return "nameTaken";

  const owned = tx
    .select({ id: tags.id })
    .from(tags)
    .where(and(inArray(tags.id, tagIds), eq(tags.userId, userId)))
    .all();
  return owned.length === tagIds.length ? null : "tagNotFound";
}

export async function createTimeline(input: unknown): Promise<CreateTimelineResult> {
  const parsed = timelineSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, errorKey: invalidKey(parsed.error) };
  }

  const { name, tagIds } = parsed.data;
  const userId = await currentUserId();

  return writeTransaction((tx) => {
    const errorKey = rejectionFor(tx, userId, parsed.data);
    if (errorKey) return { ok: false, errorKey };

    const last = tx
      .select({ value: max(timelines.sortOrder) })
      .from(timelines)
      .where(eq(timelines.userId, userId))
      .get();

    const { id } = tx
      .insert(timelines)
      .values({ name, userId, sortOrder: (last?.value ?? -1) + 1 })
      .returning({ id: timelines.id })
      .get();
    tx.insert(timelineTags)
      .values(tagIds.map((tagId) => ({ timelineId: id, tagId })))
      .run();

    revalidatePath("/timelines");
    return { ok: true, id };
  });
}

/**
 * Replaces the name and the tag set. The reading position is left alone: it is
 * a place in the order every timeline shares, so it stays valid whatever the
 * timeline now contains.
 */
export async function updateTimeline(id: number, input: unknown): Promise<TimelinesResult> {
  const parsed = timelineSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, errorKey: invalidKey(parsed.error) };
  }

  const { name, tagIds } = parsed.data;
  const userId = await currentUserId();

  return writeTransaction((tx) => {
    const errorKey = rejectionFor(tx, userId, parsed.data, id);
    if (errorKey) return { ok: false, errorKey };

    const result = tx
      .update(timelines)
      .set({ name })
      .where(and(eq(timelines.id, id), eq(timelines.userId, userId)))
      .run();
    // Before `timeline_tags` is touched: that table carries no owner, so this
    // is the only thing standing between an id and another user's tag set.
    if (result.changes === 0) {
      return { ok: false, errorKey: "notFound" };
    }

    tx.delete(timelineTags).where(eq(timelineTags.timelineId, id)).run();
    tx.insert(timelineTags)
      .values(tagIds.map((tagId) => ({ timelineId: id, tagId })))
      .run();

    revalidatePath("/timelines");
    return { ok: true };
  });
}

export async function deleteTimelines(ids: number[]): Promise<DeleteTimelinesResult> {
  if (ids.length === 0) return { ok: true, deleted: 0 };

  const userId = await currentUserId();

  return writeTransaction((tx) => {
    const result = tx
      .delete(timelines)
      .where(and(inArray(timelines.id, ids), eq(timelines.userId, userId)))
      .run();

    revalidatePath("/timelines");
    return { ok: true, deleted: result.changes };
  });
}

/**
 * Stores `orderedIds` as the display order. It must name every timeline the
 * caller has, exactly once: a list that doesn't was built from a page that is
 * out of date, and applying part of it would leave duplicate positions.
 */
export async function reorderTimelines(orderedIds: number[]): Promise<TimelinesResult> {
  const userId = await currentUserId();

  return writeTransaction((tx) => {
    const owned = tx
      .select({ id: timelines.id })
      .from(timelines)
      .where(eq(timelines.userId, userId))
      .all();

    const requested = new Set(orderedIds);
    const complete =
      requested.size === orderedIds.length &&
      requested.size === owned.length &&
      owned.every((row) => requested.has(row.id));
    if (!complete) return { ok: false, errorKey: "orderOutdated" };

    orderedIds.forEach((id, sortOrder) => {
      tx.update(timelines).set({ sortOrder }).where(eq(timelines.id, id)).run();
    });

    revalidatePath("/timelines");
    return { ok: true };
  });
}
