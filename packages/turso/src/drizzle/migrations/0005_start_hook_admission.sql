CREATE TABLE `workflow_start_hook_decisions` (
	`run_id` text PRIMARY KEY NOT NULL,
	`token` text NOT NULL,
	`outcome` text NOT NULL,
	`conflicting_run_id` text,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_start_hook_decisions_expires` ON `workflow_start_hook_decisions` (`expires_at`);--> statement-breakpoint
ALTER TABLE `workflow_runs` ADD `start_hook` blob;