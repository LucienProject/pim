-- Version du modèle de données (langues, attributs, types, arborescence), pour le cache de src/model.ts.
-- Chaque écriture dans ces tables incrémente le compteur, dans la même transaction.
SET search_path = pim;

CREATE TABLE model_version (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  n         bigint NOT NULL DEFAULT 0
);
INSERT INTO model_version DEFAULT VALUES;
-- L'application ne modifie pas le compteur elle-même : seuls les déclencheurs le font.
REVOKE INSERT, UPDATE, DELETE ON model_version FROM pim_app;

-- SECURITY DEFINER : le compteur avance pour toute écriture du modèle, sans droit d'écriture direct.
CREATE FUNCTION bump_model_version() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pim, pg_temp AS $$
BEGIN
  UPDATE model_version SET n = n + 1;
  RETURN NULL;
END $$;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['locale', 'attribute', 'document_type', 'document_type_attribute', 'category'] LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON pim.%I
                    FOR EACH STATEMENT EXECUTE FUNCTION bump_model_version()', t || '_model_version', t);
  END LOOP;
END $$;
