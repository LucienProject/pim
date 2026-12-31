-- Liens sur les valeurs de liste, comme dans l'ancien PIM (liens d'origine « eav_value ») : un échantillon de
-- couleur, un pictogramme de matière, des produits associés à une valeur…
-- Un type de nature « value » ne porte que des types de lien ; un attribut liste peut en désigner un, et chacune
-- de ses valeurs porte alors les liens de ce type. (Dans l'ancien PIM, ces types de lien valent pour toutes les
-- valeurs de toutes les listes : ici, un même type de valeur peut servir à toutes les listes, ou à une seule.)
SET search_path = pim;

ALTER TABLE document_type DROP CONSTRAINT document_type_kind_check;
ALTER TABLE document_type ADD CHECK (kind IN ('product', 'category', 'variant', 'value'));

ALTER TABLE attribute ADD COLUMN value_type_id int;
ALTER TABLE attribute ADD COLUMN value_type_kind text GENERATED ALWAYS AS ('value') STORED;
ALTER TABLE attribute ADD FOREIGN KEY (value_type_id, value_type_kind) REFERENCES document_type (id, kind);
ALTER TABLE attribute ADD CHECK (value_type_id IS NULL OR data_type IN ('option', 'options'));

-- Un type de valeur ne porte pas d'attributs : une valeur de liste n'a que son code et ses libellés.
CREATE FUNCTION check_value_type_attribute() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM document_type WHERE id = NEW.document_type_id AND kind = 'value') THEN
    RAISE EXCEPTION 'un type de valeur ne porte pas d''attributs' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER document_type_attribute_value_type BEFORE INSERT OR UPDATE ON document_type_attribute
  FOR EACH ROW EXECUTE FUNCTION check_value_type_attribute();

CREATE TABLE option_link (
  option_id         int NOT NULL REFERENCES attribute_option ON DELETE CASCADE,
  link_type_id      int NOT NULL REFERENCES link_type ON DELETE CASCADE,
  target_product_id bigint REFERENCES product ON DELETE CASCADE,
  target_asset_id   bigint REFERENCES asset ON DELETE CASCADE,
  position          int NOT NULL,
  CHECK ((target_product_id IS NULL) <> (target_asset_id IS NULL)),
  UNIQUE (option_id, link_type_id, target_product_id),
  UNIQUE (option_id, link_type_id, target_asset_id)
);
CREATE INDEX ON option_link (option_id, link_type_id, position);
CREATE INDEX ON option_link (target_product_id) WHERE target_product_id IS NOT NULL;
CREATE INDEX ON option_link (target_asset_id) WHERE target_asset_id IS NOT NULL;
