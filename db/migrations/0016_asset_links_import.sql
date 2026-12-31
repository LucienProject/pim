-- Liens portés par les médias, et import des médias par fichier, comme dans l'ancien PIM : un type de média porte
-- des types de lien (vers des médias ou des produits) ; un fichier CSV ou Excel crée ou met à jour des médias,
-- chacun téléchargé depuis l'URL de sa ligne (modèle « asset » de l'ancien PIM).
SET search_path = pim;

CREATE TABLE asset_link (
  asset_id          bigint NOT NULL REFERENCES asset ON DELETE CASCADE,
  link_type_id      int NOT NULL REFERENCES link_type ON DELETE CASCADE,
  target_product_id bigint REFERENCES product ON DELETE CASCADE,
  target_asset_id   bigint REFERENCES asset ON DELETE CASCADE,
  position          int NOT NULL,
  CHECK ((target_product_id IS NULL) <> (target_asset_id IS NULL)),
  CHECK (target_asset_id IS DISTINCT FROM asset_id),
  UNIQUE (asset_id, link_type_id, target_product_id),
  UNIQUE (asset_id, link_type_id, target_asset_id)
);
CREATE INDEX ON asset_link (asset_id, link_type_id, position);
CREATE INDEX ON asset_link (target_product_id) WHERE target_product_id IS NOT NULL;
CREATE INDEX ON asset_link (target_asset_id) WHERE target_asset_id IS NOT NULL;

ALTER TABLE import_run DROP CONSTRAINT import_run_kind_check;
ALTER TABLE import_run ADD CHECK (kind IN ('products', 'categories', 'options', 'media'));
