-- the bookmaker's own id of a bet (printed on the slip): the same id is the same bet, another id is another bet
ALTER TABLE tg_posts ADD COLUMN IF NOT EXISTS slip_id varchar(40);
CREATE INDEX IF NOT EXISTS tg_posts_slip_id_idx ON tg_posts (handle, slip_id) WHERE slip_id IS NOT NULL;
-- the series score when a tip was posted during its match («1:0»)
ALTER TABLE tg_posts ADD COLUMN IF NOT EXISTS live_score varchar(12);
