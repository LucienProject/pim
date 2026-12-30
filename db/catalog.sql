-- Annuaire des clients, dans la base centrale. Rejouable : chaque instruction est idempotente.
-- Chaque client a sa propre base (db/schema.sql) et son propre index Elasticsearch.
CREATE SCHEMA IF NOT EXISTS catalog;

CREATE TABLE IF NOT EXISTS catalog.tenant (
  id           int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- Le code entre dans des noms de base et d'index : minuscules, chiffres et _ uniquement.
  code         text NOT NULL UNIQUE CHECK (code ~ '^[a-z][a-z0-9_]{0,30}$'),
  database     text NOT NULL UNIQUE,
  search_index text NOT NULL UNIQUE,
  -- 'provisioning' tant que base, schéma et index ne sont pas tous créés : un client inachevé n'est jamais servi.
  status       text NOT NULL DEFAULT 'provisioning' CHECK (status IN ('provisioning', 'active')),
  created_at   timestamptz NOT NULL DEFAULT now()
);
-- Copie de la dernière migration appliquée dans la base du client, pour suivre tous les clients d'un coup.
-- La référence reste la table migration.applied de chaque base.
ALTER TABLE catalog.tenant ADD COLUMN IF NOT EXISTS schema_version int NOT NULL DEFAULT 0;

-- Jetons d'API. Seule l'empreinte SHA-256 est conservée : un jeton perdu se révoque et se remplace.
-- profile : profil d'accès du jeton (droits par branche) ; NULL = accès complet au client.
CREATE TABLE IF NOT EXISTS catalog.api_token (
  id          int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_code text NOT NULL REFERENCES catalog.tenant (code) ON DELETE CASCADE,
  name        text NOT NULL,
  token_hash  text NOT NULL UNIQUE,
  profile     text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);

-- Rôle de l'application, commun à tout le serveur. Il ne possède rien et ne fait que lire l'annuaire.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pim_app') THEN
    CREATE ROLE pim_app LOGIN PASSWORD 'pim_app';
  END IF;
END $$;
GRANT USAGE ON SCHEMA catalog TO pim_app;
GRANT SELECT ON catalog.tenant, catalog.api_token TO pim_app;
