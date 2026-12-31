-- Médias et liens, comme dans l'ancien PIM : une médiathèque de fichiers (assets), des types de lien
-- définis par type de document (vers des produits ou vers des médias), des liens ordonnés sur les fiches,
-- et des complétudes qui exigent un nombre minimal de liens d'un type.
SET search_path = pim;

-- Fichier de la médiathèque. Le fichier lui-même est sur disque (src/media.ts) ; les vignettes sont
-- produites par le worker, d'où l'état « processing » tant qu'elles ne sont pas prêtes.
CREATE TABLE asset (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code       text NOT NULL UNIQUE,
  name       text,
  file_name  text NOT NULL,
  mime_type  text NOT NULL,
  size       bigint NOT NULL,
  checksum   text NOT NULL,
  width      int,
  height     int,
  status     text NOT NULL DEFAULT 'ready' CHECK (status IN ('processing', 'ready', 'failed')),
  error      text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON asset (checksum);
CREATE INDEX ON asset (lower(coalesce(name, '') || ' ' || code || ' ' || file_name) text_pattern_ops);

CREATE TABLE link_type (
  id               int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  document_type_id int NOT NULL REFERENCES document_type ON DELETE CASCADE,
  code             text NOT NULL,
  labels           jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(labels) = 'object'),
  position         int NOT NULL DEFAULT 0,
  target           text NOT NULL CHECK (target IN ('product', 'asset')),
  -- Pour un lien vers des produits : limité à un type de produit, ou à tous (NULL).
  target_type_id   int,
  target_type_kind text NOT NULL GENERATED ALWAYS AS ('product') STORED,
  max_items        int CHECK (max_items > 0),
  UNIQUE (document_type_id, code),
  UNIQUE (id, document_type_id),
  FOREIGN KEY (target_type_id, target_type_kind) REFERENCES document_type (id, kind) ON DELETE CASCADE,
  CHECK (target = 'product' OR target_type_id IS NULL)
);

-- Liens d'un produit, ordonnés par type. La cible est un produit ou un média, jamais les deux.
CREATE TABLE product_link (
  product_id        bigint NOT NULL REFERENCES product ON DELETE CASCADE,
  link_type_id      int NOT NULL REFERENCES link_type ON DELETE CASCADE,
  target_product_id bigint REFERENCES product ON DELETE CASCADE,
  target_asset_id   bigint REFERENCES asset ON DELETE CASCADE,
  position          int NOT NULL,
  CHECK ((target_product_id IS NULL) <> (target_asset_id IS NULL)),
  CHECK (target_product_id IS DISTINCT FROM product_id),
  UNIQUE (product_id, link_type_id, target_product_id),
  UNIQUE (product_id, link_type_id, target_asset_id)
);
CREATE INDEX ON product_link (product_id, link_type_id, position);
CREATE INDEX ON product_link (target_product_id) WHERE target_product_id IS NOT NULL;
CREATE INDEX ON product_link (target_asset_id) WHERE target_asset_id IS NOT NULL;

-- Une complétude peut exiger au moins N liens d'un type (« 2 visuels »), en plus de ses attributs.
CREATE TABLE completeness_link (
  completeness_id  int NOT NULL,
  document_type_id int NOT NULL,
  link_type_id     int NOT NULL,
  minimum          int NOT NULL DEFAULT 1 CHECK (minimum > 0),
  PRIMARY KEY (completeness_id, link_type_id),
  FOREIGN KEY (completeness_id, document_type_id) REFERENCES completeness (id, document_type_id) ON DELETE CASCADE,
  FOREIGN KEY (link_type_id, document_type_id) REFERENCES link_type (id, document_type_id) ON DELETE CASCADE
);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['link_type', 'completeness_link'] LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON pim.%I
                    FOR EACH STATEMENT EXECUTE FUNCTION bump_model_version()', t || '_model_version', t);
  END LOOP;
END $$;
