CREATE TABLE `profiles` (
  `id` text PRIMARY KEY NOT NULL,
  `owner_id` text NOT NULL,
  `handle` text COLLATE NOCASE NOT NULL,
  `display_name` text NOT NULL,
  `bio` text DEFAULT '' NOT NULL,
  `starting_balance` real NOT NULL,
  `risk_percent` real DEFAULT 1 NOT NULL,
  `is_public` integer DEFAULT 1 NOT NULL,
  `revision` integer DEFAULT 0 NOT NULL,
  `created_at` text NOT NULL,
  `updated_at` text NOT NULL,
  CHECK (`starting_balance` >= 100 AND `starting_balance` <= 100000000),
  CHECK (`risk_percent` >= 0.01 AND `risk_percent` <= 10),
  CHECK (`is_public` IN (0, 1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `profiles_owner_unique` ON `profiles` (`owner_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `profiles_handle_unique` ON `profiles` (`handle`);
--> statement-breakpoint
CREATE INDEX `profiles_public_updated` ON `profiles` (`is_public`, `updated_at`);
--> statement-breakpoint
CREATE TABLE `trades` (
  `id` text PRIMARY KEY NOT NULL,
  `profile_id` text NOT NULL REFERENCES `profiles` (`id`) ON DELETE CASCADE,
  `date` text NOT NULL,
  `time` text DEFAULT '12:00' NOT NULL,
  `symbol` text NOT NULL,
  `side` text NOT NULL,
  `planned_rr` real NOT NULL,
  `risk_percent` real NOT NULL,
  `outcome` text NOT NULL,
  `notes` text DEFAULT '' NOT NULL,
  `created_at` text NOT NULL,
  `updated_at` text NOT NULL,
  CHECK (`side` IN ('long', 'short')),
  CHECK (`outcome` IN ('win', 'loss', 'breakeven')),
  CHECK (`planned_rr` >= 0.01 AND `planned_rr` <= 100),
  CHECK (`risk_percent` >= 0.01 AND `risk_percent` <= 10)
);
--> statement-breakpoint
CREATE INDEX `trades_profile_chronological` ON `trades` (`profile_id`, `date`, `time`, `id`);
