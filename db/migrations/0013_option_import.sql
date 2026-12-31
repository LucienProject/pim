-- Import et export des listes de valeurs, comme le modèle « predefined_value » de l'ancien PIM : une ligne par
-- valeur (attribut, code, libellés et descriptions par langue), et ses liens.
SET search_path = pim;

-- Description traduite d'une valeur, à côté de son libellé (value_description de l'ancien PIM).
ALTER TABLE attribute_option ADD COLUMN descriptions jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(descriptions) = 'object');

ALTER TABLE import_run DROP CONSTRAINT import_run_kind_check;
ALTER TABLE import_run ADD CHECK (kind IN ('products', 'categories', 'options'));

-- Rang de la prochaine valeur d'une liste (max(position)) : lu à chaque création, sans parcourir la liste.
CREATE INDEX ON attribute_option (attribute_id, position);
