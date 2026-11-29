CREATE TABLE `indexnow_queue` (
	`url` text PRIMARY KEY NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `indexnow_queue_created_at_idx` ON `indexnow_queue` (`created_at`);