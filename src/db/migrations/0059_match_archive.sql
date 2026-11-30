-- 0059: the predictor's long history — finished series from OpenDota (Dota 2, 2 years) and Liquipedia tournament pages (CS2, with map names);
-- kept apart from matches_history (the app's own feed archive), read together by the predictor. Transfers: Liquipedia's Portal:Transfers.
CREATE TABLE IF NOT EXISTS match_archive (
  ext_id varchar(200) PRIMARY KEY,      -- od:<series id> / od:m<match id> / lp:<page>:<team1>:<team2>:<n>
  game varchar(10) NOT NULL,
  start_at timestamptz NOT NULL,
  team1 varchar(200) NOT NULL,
  team2 varchar(200) NOT NULL,
  score1 smallint NOT NULL,
  score2 smallint NOT NULL,
  match_type varchar(10),               -- BO1 / BO3 / BO5
  tier varchar(2),
  tournament varchar(300),
  maps jsonb,                           -- [{ "map": "Mirage" | null, "s1": 13, "s2": 9, "w": 1 }]
  source varchar(20) NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS match_archive_game_start ON match_archive(game, start_at);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS team_transfers (
  key varchar(400) PRIMARY KEY,         -- game|date|player|from|to
  game varchar(10) NOT NULL,
  date date NOT NULL,
  player varchar(200),
  from_team varchar(200),
  to_team varchar(200),
  role varchar(60),
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS team_transfers_game_date ON team_transfers(game, date);
