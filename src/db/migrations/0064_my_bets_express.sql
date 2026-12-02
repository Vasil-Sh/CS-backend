-- «Мої ставки»: an express (2–10 events in one bet) keeps its events here; the bets are the logged-in admin's own
ALTER TABLE my_bets ADD COLUMN IF NOT EXISTS legs jsonb;
CREATE INDEX IF NOT EXISTS my_bets_owner_idx ON my_bets (created_by);
