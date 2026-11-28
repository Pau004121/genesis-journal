CREATE TABLE `trade_images` (
  `id` text PRIMARY KEY NOT NULL,
  `profile_id` text NOT NULL REFERENCES `profiles` (`id`) ON DELETE CASCADE,
  `trade_id` text NOT NULL REFERENCES `trades` (`id`) ON DELETE CASCADE,
  `name` text NOT NULL,
  `content_type` text NOT NULL,
  `byte_size` integer NOT NULL,
  `is_public` integer DEFAULT 0 NOT NULL,
  `object_key` text NOT NULL,
  `created_at` text NOT NULL,
  CHECK (`content_type` IN ('image/jpeg', 'image/png', 'image/webp')),
  CHECK (`byte_size` > 0 AND `byte_size` <= 5242880),
  CHECK (`is_public` IN (0, 1))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `trade_images_object_unique` ON `trade_images` (`object_key`);
--> statement-breakpoint
CREATE INDEX `trade_images_profile_trade` ON `trade_images` (`profile_id`, `trade_id`, `created_at`, `id`);
