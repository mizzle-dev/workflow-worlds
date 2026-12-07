CREATE TABLE `workflow_rate_limits` (
	`key` text PRIMARY KEY NOT NULL,
	`tat_us` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `workflow_rate_tripwire` (
	`moved` integer NOT NULL,
	CONSTRAINT "rate_tat_moved" CHECK("workflow_rate_tripwire"."moved" = 0)
);
