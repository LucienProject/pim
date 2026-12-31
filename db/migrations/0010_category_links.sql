-- Liens sur les nœuds de l'arborescence interne, comme sur les classifications de l'ancien PIM : un nœud
-- typé porte les liens des types de lien de son type (visuel de rayon, produits mis en avant…).
SET search_path = pim;

CREATE TABLE category_link (
  category_id       int NOT NULL REFERENCES category ON DELETE CASCADE,
  link_type_id      int NOT NULL REFERENCES link_type ON DELETE CASCADE,
  target_product_id bigint REFERENCES product ON DELETE CASCADE,
  target_asset_id   bigint REFERENCES asset ON DELETE CASCADE,
  position          int NOT NULL,
  CHECK ((target_product_id IS NULL) <> (target_asset_id IS NULL)),
  UNIQUE (category_id, link_type_id, target_product_id),
  UNIQUE (category_id, link_type_id, target_asset_id)
);
CREATE INDEX ON category_link (category_id, link_type_id, position);
CREATE INDEX ON category_link (target_product_id) WHERE target_product_id IS NOT NULL;
CREATE INDEX ON category_link (target_asset_id) WHERE target_asset_id IS NOT NULL;
