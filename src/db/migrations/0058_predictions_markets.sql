-- 0058: the predictor v2 — every bet on the match (markets), the best one, how sure (range, trust 1–5), the stake (% of the bank),
-- the price when it was first recommended and the last one before the start (CLV), the opening match prices, the best bet's result
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS markets jsonb;
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS best jsonb;
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS conf smallint;
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS p_range numeric(5, 3);
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS stake_pct numeric(5, 1);
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS open1 numeric(8, 3);
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS open2 numeric(8, 3);
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS tip_key varchar(20);
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS tip_label varchar(200);
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS tip_verdict varchar(10);
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS tip_coeff numeric(8, 3);
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS tip_p numeric(6, 4);
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS tip_at timestamptz;
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS close_coeff numeric(8, 3);
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS score1 smallint;
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS score2 smallint;
ALTER TABLE predictions ADD COLUMN IF NOT EXISTS tip_won boolean;
