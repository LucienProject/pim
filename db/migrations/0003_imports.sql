-- Imports de fichiers (CSV, XLSX) : produits ou arborescence interne.
SET search_path = pim;

CREATE TABLE import_run (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind        text NOT NULL CHECK (kind IN ('products', 'categories')),
  file_name   text NOT NULL,
  format      text NOT NULL CHECK (format IN ('csv', 'xlsx')),
  -- draft : fichier analysé, correspondance modifiable. Un import terminé peut être relancé.
  status      text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'running', 'done', 'failed')),
  dry_run     boolean NOT NULL DEFAULT false,
  -- Format détecté (séparateur, encodage), options et correspondance colonne -> cible.
  analysis    jsonb NOT NULL,
  options     jsonb NOT NULL DEFAULT '{}',
  mapping     jsonb NOT NULL,
  counts      jsonb,
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  started_at  timestamptz,
  finished_at timestamptz
);

-- Erreurs ligne par ligne. Plafonnées par import (voir src/importer.ts) ; le compteur, lui, est exact.
CREATE TABLE import_error (
  run_id  bigint NOT NULL REFERENCES import_run ON DELETE CASCADE,
  seq     int NOT NULL,
  line    int NOT NULL,
  "column" text,
  code    text,
  message text NOT NULL,
  PRIMARY KEY (run_id, seq)
);
