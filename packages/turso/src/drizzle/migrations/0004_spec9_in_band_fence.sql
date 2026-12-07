CREATE TABLE `workflow_fence_tripwire` (
	`refused` integer NOT NULL,
	CONSTRAINT "in_band_superseded" CHECK("workflow_fence_tripwire"."refused" = 0)
);
--> statement-breakpoint
DROP INDEX `idx_events_entity_creation`;--> statement-breakpoint
ALTER TABLE `workflow_events` ADD `seq_in_band` integer;--> statement-breakpoint
CREATE UNIQUE INDEX `idx_events_entity_creation` ON `workflow_events` (`run_id`,`correlation_id`,`type`) WHERE ("workflow_events"."type" = 'hook_created' AND "workflow_events"."spec_version" IS NOT NULL) OR ("workflow_events"."type" IN ('step_created', 'wait_created', 'wait_completed') AND "workflow_events"."spec_version" IS NOT NULL AND "workflow_events"."spec_version" < 9);--> statement-breakpoint
ALTER TABLE `queue_messages` ADD `delivery_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `queue_messages` ADD `handoffs` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `queue_messages` ADD `gate_run_id` text;--> statement-breakpoint
ALTER TABLE `queue_messages` ADD `lease_until` text;--> statement-breakpoint
ALTER TABLE `queue_messages` ADD `live_key` text;--> statement-breakpoint
CREATE INDEX `idx_queue_gate` ON `queue_messages` (`gate_run_id`,`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `idx_queue_live_key` ON `queue_messages` (`live_key`) WHERE "queue_messages"."live_key" IS NOT NULL AND "queue_messages"."status" IN ('pending', 'processing');