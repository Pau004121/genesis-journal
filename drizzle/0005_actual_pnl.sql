ALTER TABLE `trades` ADD `actual_pnl_input` real;
--> statement-breakpoint
ALTER TABLE `trades` ADD `actual_planned_rr_input` real;
--> statement-breakpoint
ALTER TABLE `trades` ADD `tp_hit` integer;
--> statement-breakpoint
ALTER TABLE `trades` ADD `fib_target` text;
