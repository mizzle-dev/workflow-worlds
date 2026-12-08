ALTER TABLE `workflow_hooks` ADD `token_retention_until` text;--> statement-breakpoint
ALTER TABLE `workflow_hooks` ADD `claimed_from` blob;--> statement-breakpoint
ALTER TABLE `workflow_hooks` ADD `release_at` text;