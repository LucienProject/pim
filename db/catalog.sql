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

-- Nom affiché du client (le code, lui, sert aux noms techniques).
ALTER TABLE catalog.tenant ADD COLUMN IF NOT EXISTS name text;

-- Comptes utilisateurs. Un compte peut appartenir à plusieurs clients (intégrateur, agence) : ses droits
-- sont portés par chaque rattachement (membership). L'email est unique sans tenir compte de la casse.
CREATE TABLE IF NOT EXISTS catalog.user_account (
  id                  int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email               text NOT NULL,
  name                text NOT NULL,
  password_hash       text NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  password_changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS user_account_email ON catalog.user_account (lower(email));

-- Rôle dans un client : admin (tout, dont modèle et utilisateurs), editor (fiches), reader (lecture).
-- profile : profil d'accès du client qui limite l'éditeur ou le lecteur à des branches ; un admin voit tout.
CREATE TABLE IF NOT EXISTS catalog.membership (
  user_id     int NOT NULL REFERENCES catalog.user_account ON DELETE CASCADE,
  tenant_code text NOT NULL REFERENCES catalog.tenant (code) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN ('admin', 'editor', 'reader')),
  profile     text CHECK (role <> 'admin' OR profile IS NULL),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, tenant_code)
);
CREATE INDEX IF NOT EXISTS membership_tenant ON catalog.membership (tenant_code);

-- Sessions du navigateur (cookie HttpOnly). Seule l'empreinte du jeton est gardée. Une session ouvre un
-- client : elle tombe d'elle-même si le rattachement disparaît.
CREATE TABLE IF NOT EXISTS catalog.session (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  token_hash   text NOT NULL UNIQUE,
  user_id      int NOT NULL REFERENCES catalog.user_account ON DELETE CASCADE,
  tenant_code  text NOT NULL REFERENCES catalog.tenant (code) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS session_by_user ON catalog.session (user_id);

CREATE TABLE IF NOT EXISTS catalog.invitation (
  id          int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_code text NOT NULL REFERENCES catalog.tenant (code) ON DELETE CASCADE,
  email       text NOT NULL,
  role        text NOT NULL CHECK (role IN ('admin', 'editor', 'reader')),
  profile     text CHECK (role <> 'admin' OR profile IS NULL),
  token_hash  text NOT NULL UNIQUE,
  invited_by  int REFERENCES catalog.user_account ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  accepted_at timestamptz,
  revoked_at  timestamptz
);

CREATE TABLE IF NOT EXISTS catalog.password_reset (
  token_hash text PRIMARY KEY,
  user_id    int NOT NULL REFERENCES catalog.user_account ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at    timestamptz
);

-- Emails à envoyer (invitations, réinitialisations). Prototype : rien ne les envoie, ils sont journalisés
-- et lisibles par `node src/cli.ts mails`.
CREATE TABLE IF NOT EXISTS catalog.mail_outbox (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  recipient  text NOT NULL,
  subject    text NOT NULL,
  body       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at    timestamptz
);

-- Tâches de fond (exports, imports, effacements de valeurs), traitées par le worker (src/worker.ts).
-- Une tâche prise est louée (locked_until) et son bail renouvelé tant qu'elle tourne : si le worker
-- s'arrête, le bail expire et un autre la reprend, jusqu'à max_attempts tentatives.
CREATE TABLE IF NOT EXISTS catalog.job (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind         text NOT NULL,
  tenant_code  text NOT NULL REFERENCES catalog.tenant (code) ON DELETE CASCADE,
  payload      jsonb NOT NULL DEFAULT '{}',
  -- Deux demandes identiques en attente n'en font qu'une (ex. effacements d'un client).
  dedupe_key   text,
  status       text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  attempts     int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 3,
  locked_by    text,
  locked_until timestamptz,
  error        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  started_at   timestamptz,
  finished_at  timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS job_dedupe ON catalog.job (dedupe_key) WHERE status = 'queued';
-- Sortes de tâches : la contrainte est reposée à chaque passage, pour suivre les ajouts.
ALTER TABLE catalog.job DROP CONSTRAINT IF EXISTS job_kind_check;
ALTER TABLE catalog.job ADD CONSTRAINT job_kind_check CHECK (kind IN ('export', 'import', 'purge', 'media'));
CREATE INDEX IF NOT EXISTS job_open ON catalog.job (id) WHERE status IN ('queued', 'running');

-- Rôle de l'application, commun à tout le serveur. Il ne possède rien : il lit l'annuaire, et gère
-- comptes, sessions, invitations et jetons. Créer un client (base, index) reste au rôle d'administration.
DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'pim_app') THEN
    CREATE ROLE pim_app LOGIN PASSWORD 'pim_app';
  END IF;
END $$;
GRANT USAGE ON SCHEMA catalog TO pim_app;
GRANT SELECT ON catalog.tenant, catalog.api_token TO pim_app;
GRANT INSERT, UPDATE ON catalog.api_token TO pim_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON catalog.user_account, catalog.membership, catalog.session, catalog.invitation,
  catalog.password_reset, catalog.mail_outbox, catalog.job TO pim_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA catalog TO pim_app;
