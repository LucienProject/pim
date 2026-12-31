-- Médias enrichis, comme les assets de l'ancien PIM : un type de média (attributs, groupes), un rangement dans
-- l'arbre des médias (distinct de l'arborescence des produits, comme le catalogue des médias de l'ancien PIM),
-- et des étiquettes, saisies à la main ou posées par un étiqueteur automatique (avec un taux de confiance).
SET search_path = pim;

ALTER TABLE document_type DROP CONSTRAINT document_type_kind_check;
ALTER TABLE document_type ADD CHECK (kind IN ('product', 'category', 'variant', 'value', 'asset'));

-- Nœuds de l'arbre des médias : un média occupe au plus un nœud, et un nœud qui range des médias ou a des
-- sous-nœuds ne se supprime pas.
CREATE TABLE asset_folder (
  id        int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  parent_id int REFERENCES asset_folder ON DELETE RESTRICT,
  code      text NOT NULL UNIQUE CHECK (code ~ '^[A-Za-z0-9_-]{1,150}$'),
  labels    jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(labels) = 'object'),
  position  int NOT NULL DEFAULT 0,
  CHECK (parent_id <> id)
);
CREATE INDEX ON asset_folder (parent_id);

-- Pas de boucle dans l'arbre : un nœud ne descend pas de lui-même.
CREATE FUNCTION check_asset_folder_cycle() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.parent_id IS NOT NULL AND EXISTS (
    WITH RECURSIVE up AS (SELECT id, parent_id FROM asset_folder WHERE id = NEW.parent_id
                          UNION ALL SELECT f.id, f.parent_id FROM asset_folder f JOIN up ON f.id = up.parent_id)
    SELECT 1 FROM up WHERE id = NEW.id) THEN
    RAISE EXCEPTION 'un nœud ne peut pas être rangé sous lui-même ou sous un de ses sous-nœuds' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER asset_folder_cycle BEFORE UPDATE OF parent_id ON asset_folder FOR EACH ROW EXECUTE FUNCTION check_asset_folder_cycle();

ALTER TABLE asset ADD COLUMN folder_id int REFERENCES asset_folder ON DELETE RESTRICT;
CREATE INDEX ON asset (folder_id);
ALTER TABLE asset ADD COLUMN document_type_id int;
ALTER TABLE asset ADD COLUMN type_kind text GENERATED ALWAYS AS ('asset') STORED;
ALTER TABLE asset ADD FOREIGN KEY (document_type_id, type_kind) REFERENCES document_type (id, kind);
CREATE INDEX ON asset (document_type_id);

-- Valeurs des attributs d'un média, rangées comme celles des produits : une ligne par langue, 0 = non traduit.
CREATE TABLE asset_values (
  asset_id  bigint NOT NULL REFERENCES asset ON DELETE CASCADE,
  locale_id smallint NOT NULL,
  values    jsonb NOT NULL,
  PRIMARY KEY (asset_id, locale_id)
);

-- Étiquettes, en minuscules. source = manual (saisie) ou auto (étiqueteur, avec son taux de confiance entre 0 et 1).
-- Une étiquette saisie l'emporte sur la même étiquette automatique.
CREATE TABLE asset_tag (
  asset_id   bigint NOT NULL REFERENCES asset ON DELETE CASCADE,
  tag        text NOT NULL CHECK (tag = lower(tag) AND length(tag) BETWEEN 1 AND 100),
  source     text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'auto')),
  confidence real CHECK (confidence BETWEEN 0 AND 1),
  PRIMARY KEY (asset_id, tag),
  CHECK (source = 'auto' OR confidence IS NULL)
);
CREATE INDEX ON asset_tag (tag);
