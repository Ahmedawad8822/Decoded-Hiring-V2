ALTER TABLE `admin_audit_log` ADD `prev_hash` text;--> statement-breakpoint
ALTER TABLE `admin_audit_log` ADD `row_hash` text;--> statement-breakpoint
CREATE UNIQUE INDEX `admin_audit_log_prev_hash_unique` ON `admin_audit_log` (`prev_hash`);