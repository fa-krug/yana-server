import fs from "node:fs";
import path from "node:path";

import { asc } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { expect, it } from "vitest";

import * as schema from "./schema";
import { freshDatabase, MIGRATIONS_FOLDER } from "./test-support";

/**
 * The data statement at the end of `drizzle/0026_add_timelines.sql`. The schema
 * comes from the real migrator; only that one statement is replayed by hand,
 * against rows seeded to look like ones written before the column existed (the
 * same approach, and the same reasoning, as merge-duplicate-articles.test.ts).
 */
const BACKFILL_SQL = fs
  .readFileSync(path.join(MIGRATIONS_FOLDER, "0026_add_timelines.sql"), "utf-8")
  .split("--> statement-breakpoint")
  .at(-1)!;

it("0026 backfills a position's article date while the article still exists", () => {
  const connection = freshDatabase();
  const db = drizzle(connection, { schema });
  const createdAt = new Date("2026-08-10T12:05:00Z");
  const before = new Date("2026-08-15T09:30:00Z");

  db.insert(schema.users)
    .values(["exists", "deleted", "unset"].map((id) => ({ id, email: `${id}@example.com` })))
    .run();
  db.insert(schema.feeds).values({ id: 1, name: "F", userId: "exists" }).run();
  db.insert(schema.articles)
    .values({ id: 5, name: "A", identifier: "a", date: new Date(0), createdAt, feedId: 1 })
    .run();
  db.insert(schema.userSettings)
    .values([
      { userId: "exists", readingPositionArticleId: 5, readingPositionUpdatedAt: before },
      { userId: "deleted", readingPositionArticleId: 99, readingPositionUpdatedAt: before },
      { userId: "unset" },
    ])
    .run();

  connection.exec(BACKFILL_SQL);

  const rows = db
    .select({
      userId: schema.userSettings.userId,
      articleId: schema.userSettings.readingPositionArticleId,
      articleCreatedAt: schema.userSettings.readingPositionArticleCreatedAt,
      updatedAt: schema.userSettings.readingPositionUpdatedAt,
    })
    .from(schema.userSettings)
    .orderBy(asc(schema.userSettings.id))
    .all();
  expect(rows).toEqual([
    { userId: "exists", articleId: 5, articleCreatedAt: createdAt, updatedAt: before },
    { userId: "deleted", articleId: 99, articleCreatedAt: null, updatedAt: before },
    { userId: "unset", articleId: null, articleCreatedAt: null, updatedAt: null },
  ]);
  connection.close();
});
