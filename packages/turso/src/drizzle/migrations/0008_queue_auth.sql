CREATE TABLE IF NOT EXISTS `workflow_queue_auth` (
	`id` integer PRIMARY KEY NOT NULL,
	`key` text NOT NULL,
	CONSTRAINT "workflow_queue_auth_singleton" CHECK("workflow_queue_auth"."id" = 1)
);
--> statement-breakpoint
ALTER TABLE `queue_messages` ADD `auth_refusals` integer DEFAULT 0 NOT NULL;