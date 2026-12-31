-- Variantes, comme les SKU de l'ancien PIM : un objet à part, de son propre type de document (nature
-- « variante », avec ses attributs, groupes, complétudes et liens), rattaché à un produit, à une position,
-- et actif ou non. Elles vivent dans la table des produits, avec un parent : valeurs, historique, versions,
-- indexation, liens et effacements en arrière-plan leur servent tels quels.
SET search_path = pim;

ALTER TABLE document_type DROP CONSTRAINT document_type_kind_check;
ALTER TABLE document_type ADD CHECK (kind IN ('product', 'category', 'variant'));

-- Un type de produit accepte des variantes d'un type de variante (un seul : elles se présentent en tableau).
ALTER TABLE document_type ADD COLUMN variant_type_id int;
ALTER TABLE document_type ADD COLUMN variant_type_kind text GENERATED ALWAYS AS ('variant') STORED;
ALTER TABLE document_type ADD FOREIGN KEY (variant_type_id, variant_type_kind) REFERENCES document_type (id, kind);
ALTER TABLE document_type ADD CHECK (variant_type_id IS NULL OR kind = 'product');

ALTER TABLE product ADD COLUMN parent_id bigint;
ALTER TABLE product ADD COLUMN position int NOT NULL DEFAULT 0;
ALTER TABLE product ADD COLUMN active boolean NOT NULL DEFAULT true;
-- La nature suit le parent : la clé étrangère vers document_type impose alors un type de variante.
ALTER TABLE product ALTER COLUMN type_kind SET EXPRESSION AS (CASE WHEN parent_id IS NULL THEN 'product' ELSE 'variant' END);
ALTER TABLE product ADD UNIQUE (id, type_kind);
-- Le parent est un produit, jamais une variante. Supprimer un produit supprime ses variantes.
ALTER TABLE product ADD COLUMN parent_kind text GENERATED ALWAYS AS ('product') STORED;
ALTER TABLE product ADD FOREIGN KEY (parent_id, parent_kind) REFERENCES product (id, type_kind) ON DELETE CASCADE;
-- Une variante n'est pas rangée dans l'arborescence : ses droits suivent ceux de son parent.
ALTER TABLE product ADD CHECK (parent_id IS NULL OR category_id IS NULL);
CREATE INDEX ON product (parent_id, position) WHERE parent_id IS NOT NULL;
GRANT UPDATE (parent_id, position, active) ON product TO pim_app;

-- Le type d'une variante doit être celui que son parent accepte ; une variante ne redevient pas produit.
CREATE FUNCTION check_variant_parent() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE bad record;
BEGIN
  SELECT n.code, pt.code AS parent_type INTO bad FROM added n
    JOIN pim.product p ON p.id = n.parent_id JOIN pim.document_type pt ON pt.id = p.document_type_id
  WHERE n.parent_id IS NOT NULL AND pt.variant_type_id IS DISTINCT FROM n.document_type_id LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'variante « % » : le type « % » n''accepte pas ce type de variante', bad.code, bad.parent_type USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER variant_parent_insert AFTER INSERT ON product
  REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION check_variant_parent();
-- Sans liste de colonnes (incompatible avec les tables de transition) : la requête ne lit que les variantes.
CREATE TRIGGER variant_parent_update AFTER UPDATE ON product
  REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION check_variant_parent();

-- Un type de produit ne change pas de type de variante tant qu'il a des variantes.
CREATE FUNCTION check_variant_type_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.variant_type_id IS DISTINCT FROM OLD.variant_type_id
     AND EXISTS (SELECT 1 FROM pim.product v JOIN pim.product p ON p.id = v.parent_id WHERE p.document_type_id = NEW.id) THEN
    RAISE EXCEPTION 'le type « % » a des variantes : son type de variante ne change plus', NEW.code USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER variant_type_change BEFORE UPDATE OF variant_type_id ON document_type
  FOR EACH ROW EXECUTE FUNCTION check_variant_type_change();

-- Compteurs : 500 000 produits et 200 000 par type de produit, comme avant ; 500 000 variantes en plus,
-- sans plafond par type de variante. Clé 0 = total des produits, -1 = total des variantes.
CREATE OR REPLACE FUNCTION count_products() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pim, pg_temp AS $$
DECLARE d record; total int; delta int := CASE TG_OP WHEN 'INSERT' THEN 1 ELSE -1 END;
BEGIN
  -- Ordre fixe (totaux puis types) : deux imports simultanés ne peuvent pas s'interbloquer.
  FOR d IN SELECT type_kind, coalesce(document_type_id, CASE type_kind WHEN 'variant' THEN -1 ELSE 0 END) AS type_id, count(*)::int AS n
           FROM touched GROUP BY GROUPING SETS ((type_kind), (type_kind, document_type_id)) ORDER BY 2 LOOP
    INSERT INTO product_count AS p VALUES (d.type_id, delta * d.n)
      ON CONFLICT (document_type_id) DO UPDATE SET n = p.n + excluded.n RETURNING n INTO total;
    IF delta > 0 AND d.type_id = 0 AND total > 500000 THEN
      RAISE EXCEPTION 'limite dépassée : 500000 produits' USING ERRCODE = 'check_violation';
    ELSIF delta > 0 AND d.type_id = -1 AND total > 500000 THEN
      RAISE EXCEPTION 'limite dépassée : 500000 variantes' USING ERRCODE = 'check_violation';
    ELSIF delta > 0 AND d.type_id > 0 AND d.type_kind = 'product' AND total > 200000 THEN
      RAISE EXCEPTION 'limite dépassée : 200000 produits par type de document' USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  RETURN NULL;
END $$;

-- Seuls les produits entrent dans les classifications des canaux ; leurs variantes les suivent à l'export.
ALTER TABLE node_product ADD COLUMN product_kind text GENERATED ALWAYS AS ('product') STORED;
ALTER TABLE node_product ADD FOREIGN KEY (product_id, product_kind) REFERENCES product (id, type_kind) ON DELETE CASCADE;

-- Un lien vers des produits peut viser un type de produit ou un type de variante.
ALTER TABLE link_type DROP COLUMN target_type_kind;
ALTER TABLE link_type ADD FOREIGN KEY (target_type_id) REFERENCES document_type ON DELETE CASCADE;

-- Photo de l'export : le parent et l'état des variantes au moment de la photo.
ALTER TABLE export_product ADD COLUMN parent_id bigint;
