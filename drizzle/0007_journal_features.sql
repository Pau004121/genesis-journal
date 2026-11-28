ALTER TABLE `profiles` ADD `mutation_token` text;
--> statement-breakpoint
ALTER TABLE `trades` ADD `status` text DEFAULT 'closed' NOT NULL;
--> statement-breakpoint
ALTER TABLE `trades` ADD `remaining_percent` real DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `trades` ADD `has_realized_pnl` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `trades` ADD `setup_tags_json` text;
--> statement-breakpoint
ALTER TABLE `trades` ADD `review_json` text;
--> statement-breakpoint
ALTER TABLE `trades` ADD `import_key` text;
--> statement-breakpoint
CREATE UNIQUE INDEX `trades_profile_import_unique` ON `trades` (`profile_id`, `import_key`);
--> statement-breakpoint
CREATE TABLE `cash_flows` (
  `id` text PRIMARY KEY NOT NULL,
  `profile_id` text NOT NULL REFERENCES `profiles` (`id`) ON DELETE CASCADE,
  `date` text NOT NULL,
  `time` text DEFAULT '12:00' NOT NULL,
  `type` text NOT NULL,
  `amount` real NOT NULL,
  `notes` text DEFAULT '' NOT NULL,
  `created_at` text NOT NULL,
  `updated_at` text NOT NULL,
  CHECK (`type` IN ('deposit', 'withdrawal')),
  CHECK (`amount` > 0)
);
--> statement-breakpoint
CREATE INDEX `cash_flows_profile_chronological` ON `cash_flows` (`profile_id`, `date`, `time`, `id`);
