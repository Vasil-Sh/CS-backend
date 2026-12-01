-- the second reader's answer when two readers read a slip differently: the admin picks one of the two in one tap
ALTER TABLE tg_posts ADD COLUMN IF NOT EXISTS ai_alt jsonb;
