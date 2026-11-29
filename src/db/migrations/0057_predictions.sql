-- 0057: the predictor's journal — our chance for each match before it starts (the last snapshot before the start, the first one kept too),
-- the sources it came from, the verdict, and the result once the match is over (calibration, ROI by verdict, the sources' weights)
CREATE TABLE IF NOT EXISTS predictions (
  match_id varchar(500) PRIMARY KEY,
  game varchar(20) NOT NULL,
  team1 varchar(200) NOT NULL,
  team2 varchar(200) NOT NULL,
  start_at timestamptz NOT NULL,
  match_type varchar(20),
  tier varchar(2),
  tournament varchar(500),
  p1 numeric(6, 4) NOT NULL,
  first_p1 numeric(6, 4) NOT NULL,
  elo_p1 numeric(6, 4),
  rank_p1 numeric(6, 4),
  market_p1 numeric(6, 4),
  pm_p1 numeric(6, 4),
  tg_p1 numeric(6, 4),
  coeff1 numeric(8, 3),
  coeff2 numeric(8, 3),
  price_src varchar(12),
  verdict varchar(10) NOT NULL,
  side smallint,
  edge numeric(6, 4),
  flags text[] NOT NULL DEFAULT '{}',
  winner smallint,
  settled_at timestamptz,
  made_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS predictions_start_idx ON predictions (start_at);
CREATE INDEX IF NOT EXISTS predictions_open_idx ON predictions (settled_at) WHERE settled_at IS NULL;
