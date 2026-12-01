-- «СЫН БУКА - БОЛТ» marks its won tips with ✔️ and says nothing about the lost ones
UPDATE tg_channels SET rules = COALESCE(rules, '{}'::jsonb) || '{"marks":"wins"}'::jsonb WHERE handle = 'boltcast';
