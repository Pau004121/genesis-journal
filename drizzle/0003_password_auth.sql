CREATE TABLE `auth_credentials` (
  `id` text PRIMARY KEY NOT NULL,
  `owner_id` text NOT NULL,
  `username` text COLLATE NOCASE NOT NULL,
  `password_salt` text NOT NULL,
  `password_hash` text NOT NULL,
  `recovery_hash` text NOT NULL,
  `auth_version` integer DEFAULT 0 NOT NULL,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `auth_credentials_owner_unique` ON `auth_credentials` (`owner_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `auth_credentials_username_unique` ON `auth_credentials` (`username`);
--> statement-breakpoint
CREATE TABLE `auth_sessions` (
  `token_hash` text PRIMARY KEY NOT NULL,
  `credential_id` text NOT NULL REFERENCES `auth_credentials` (`id`) ON DELETE CASCADE,
  `auth_version` integer NOT NULL,
  `expires_at` integer NOT NULL,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `auth_sessions_credential_expiry` ON `auth_sessions` (`credential_id`, `expires_at`);
--> statement-breakpoint
CREATE INDEX `auth_sessions_expiry` ON `auth_sessions` (`expires_at`);
--> statement-breakpoint
CREATE TABLE `auth_rate_limits` (
  `key_hash` text PRIMARY KEY NOT NULL,
  `window_start` integer NOT NULL,
  `attempts` integer DEFAULT 0 NOT NULL,
  `updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `auth_rate_limits_updated` ON `auth_rate_limits` (`updated_at`);
