-- Remove a coluna legada weekly_rules, se ainda existir.
-- Em bancos novos a coluna nunca existiu, então o DROP NOT NULL precisa
-- ser protegido por verificação de existência (senão a migração falha).
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'schedule_configs' AND column_name = 'weekly_rules'
  ) THEN
    ALTER TABLE schedule_configs ALTER COLUMN weekly_rules DROP NOT NULL;
    ALTER TABLE schedule_configs DROP COLUMN weekly_rules;
  END IF;
END $$;
