-- the tournament's tier of a tip (from the feed or the predictor at reading; for «За рівнем турніру»)
ALTER TABLE tg_posts ADD COLUMN IF NOT EXISTS tier varchar(2);
-- «Мої ставки»: the admin's own bets — the predictor keeps their bank, ROI and CLV apart from its advice
CREATE TABLE IF NOT EXISTS my_bets (
  id serial PRIMARY KEY,
  match_id varchar(500) NOT NULL,
  game varchar(20) NOT NULL DEFAULT 'cs2',
  team1 varchar(200) NOT NULL,
  team2 varchar(200) NOT NULL,
  start_at timestamptz,
  market_key varchar(40) NOT NULL,
  label varchar(200) NOT NULL,
  odds numeric(8, 3) NOT NULL,
  stake numeric(14, 2) NOT NULL,
  currency varchar(8) NOT NULL DEFAULT 'UAH',
  advised boolean NOT NULL DEFAULT false,
  close_odds numeric(8, 3),
  result varchar(8),
  settled_at timestamptz,
  created_by varchar(100),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS my_bets_open_idx ON my_bets (result) WHERE result IS NULL;
