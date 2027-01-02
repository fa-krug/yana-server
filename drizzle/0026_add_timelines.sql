CREATE TABLE `timeline_tags` (
	`timeline_id` integer NOT NULL,
	`tag_id` integer NOT NULL,
	PRIMARY KEY(`timeline_id`, `tag_id`),
	FOREIGN KEY (`timeline_id`) REFERENCES `timelines`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`tag_id`) REFERENCES `tags`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `timeline_tags_tag_idx` ON `timeline_tags` (`tag_id`);--> statement-breakpoint
CREATE TABLE `timelines` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`user_id` text NOT NULL,
	`name` text NOT NULL,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`position_article_id` integer,
	`position_article_created_at` integer,
	`position_updated_at` integer,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "timelines_sort_order_positive" CHECK("sort_order" >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `timelines_name_user_unique` ON `timelines` (`name`,`user_id`);--> statement-breakpoint
ALTER TABLE `user_settings` ADD `reading_position_article_created_at` integer;--> statement-breakpoint
-- Give positions set before the column existed their place in the order, while
-- the article is still there to read it from. Retention deletes articles, so
-- waiting for the next PATCH would lose the place of anyone who is away longer
-- than that. Left NULL where the article is already gone. Neither timestamp on
-- the row is touched: the position itself did not change.
UPDATE `user_settings` SET `reading_position_article_created_at` = (
  SELECT `created_at` FROM `articles` WHERE `articles`.`id` = `user_settings`.`reading_position_article_id`
) WHERE `reading_position_article_id` IS NOT NULL;
