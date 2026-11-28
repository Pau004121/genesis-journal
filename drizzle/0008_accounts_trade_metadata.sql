DROP INDEX profiles_owner_unique;
--> statement-breakpoint
CREATE INDEX profiles_owner_accounts ON profiles(owner_id,created_at,id);
--> statement-breakpoint
ALTER TABLE profiles ADD COLUMN account_type TEXT NOT NULL DEFAULT 'demo' CHECK(account_type IN ('demo','backtest','broker'));
--> statement-breakpoint
ALTER TABLE trades ADD COLUMN opened_at TEXT;
--> statement-breakpoint
ALTER TABLE trades ADD COLUMN bookmarked INTEGER NOT NULL DEFAULT 0 CHECK(bookmarked IN (0,1));
--> statement-breakpoint
ALTER TABLE trade_images ADD COLUMN stage TEXT NOT NULL DEFAULT 'other' CHECK(stage IN ('before','tp','after','other'));
--> statement-breakpoint
ALTER TABLE trade_images ADD COLUMN caption TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE trade_images ADD COLUMN annotations_json TEXT;
