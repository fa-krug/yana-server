import { and, asc, like, desc, eq, count } from "drizzle-orm";

import { requireUser } from "@/lib/auth/session";
import { getDb } from "@/lib/db/client";
import { tags, type Tag } from "@/lib/db/schema";
import type { ListParams } from "@/lib/crud/params";

export type TagListRow = Tag;

import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";

const SORTABLE: Record<string, AnySQLiteColumn> = {
  name: tags.name,
  createdAt: tags.createdAt,
};

export async function listTags(params: ListParams): Promise<{
  rows: TagListRow[];
  total: number;
}> {
  const session = await requireUser();

  const term = params.q.trim();
  const search = term ? like(tags.name, `%${term}%`) : undefined;
  const where = and(eq(tags.userId, session.id), search);

  const column = SORTABLE[params.sort] ?? tags.createdAt;
  const direction = params.dir === "desc" ? desc : asc;

  const total = getDb().select({ value: count() }).from(tags).where(where).get()?.value ?? 0;

  const results = getDb()
    .select()
    .from(tags)
    .where(where)
    .orderBy(direction(column), desc(tags.id))
    .limit(params.pageSize)
    .offset((params.page - 1) * params.pageSize)
    .all();

  return {
    rows: results,
    total,
  };
}

/**
 * The columns `/tags/[id]`'s form actually renders -- not the whole `Tag`
 * row, which also carries `userId` (only ever a `WHERE`, never rendered) and
 * the two timestamps, neither read by `<TagForm>` (CLAUDE.md's "a component
 * gets the columns it renders, never the row").
 */
export type TagDetailRow = Pick<Tag, "id" | "name" | "color">;

/** Every tag the signed-in user has, by name: the options of a `<TagSelect>`. */
export async function listTagChoices(): Promise<TagDetailRow[]> {
  const session = await requireUser();
  return getDb()
    .select({ id: tags.id, name: tags.name, color: tags.color })
    .from(tags)
    .where(eq(tags.userId, session.id))
    .orderBy(asc(tags.name), asc(tags.id))
    .all();
}

export async function getTag(id: number): Promise<TagDetailRow | null> {
  const session = await requireUser();
  return (
    getDb()
      .select({ id: tags.id, name: tags.name, color: tags.color })
      .from(tags)
      .where(and(eq(tags.id, id), eq(tags.userId, session.id)))
      .get() ?? null
  );
}
