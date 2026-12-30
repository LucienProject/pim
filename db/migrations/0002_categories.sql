-- Arborescence interne du PIM : une seule par client, des nœuds manuels.
-- Règles reprises de l'ancien PIM : un produit occupe au plus un nœud, et seules les feuilles reçoivent des produits.
SET search_path = pim;

-- Un type de document décrit soit des produits, soit des nœuds de l'arborescence (leurs attributs propres).
ALTER TABLE document_type ADD COLUMN kind text NOT NULL DEFAULT 'product' CHECK (kind IN ('product', 'category'));
ALTER TABLE document_type ADD UNIQUE (id, kind);
-- La nature du type est vérifiée par clé étrangère : un produit ne peut pas prendre un type de catégorie, ni l'inverse.
ALTER TABLE product ADD COLUMN type_kind text NOT NULL GENERATED ALWAYS AS ('product') STORED;
ALTER TABLE product ADD FOREIGN KEY (document_type_id, type_kind) REFERENCES document_type (id, kind);

CREATE TABLE category (
  id               int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- RESTRICT : on ne supprime pas un nœud qui a des enfants ou des produits, rien ne disparaît en cascade.
  parent_id        int REFERENCES category ON DELETE RESTRICT,
  code             text NOT NULL UNIQUE,
  position         int NOT NULL DEFAULT 0,
  active           boolean NOT NULL DEFAULT true,
  labels           jsonb NOT NULL DEFAULT '{}',
  document_type_id int,
  type_kind        text NOT NULL GENERATED ALWAYS AS ('category') STORED,
  FOREIGN KEY (document_type_id, type_kind) REFERENCES document_type (id, kind),
  CHECK (parent_id <> id)
);
CREATE INDEX ON category (parent_id);

-- Valeurs des attributs d'un nœud, rangées comme celles des produits : une ligne par langue, 0 = non traduit.
CREATE TABLE category_values (
  category_id int NOT NULL REFERENCES category ON DELETE CASCADE,
  locale_id   smallint NOT NULL,
  values      jsonb NOT NULL,
  PRIMARY KEY (category_id, locale_id)
);

-- Une seule colonne : un produit occupe au plus un nœud, par construction.
ALTER TABLE product ADD COLUMN category_id int REFERENCES category ON DELETE RESTRICT;
CREATE INDEX ON product (category_id);
GRANT UPDATE (category_id) ON product TO pim_app;

-- Photo de l'export : le nœud du produit au moment de la photo.
ALTER TABLE export_product ADD COLUMN category_id int;

-- Produits : feuille uniquement, 1 000 produits au plus par nœud.
-- Verrou sur chaque nœud visé : deux rangements simultanés ne dépassent pas le plafond, et un nœud ne
-- reçoit pas d'enfant pendant qu'on y range un produit.
CREATE FUNCTION check_product_category() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ids int[]; node int;
BEGIN
  -- Requêtes séparées : la table "removed" n'existe que pour un UPDATE.
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT n.category_id ORDER BY n.category_id) INTO ids FROM added n WHERE n.category_id IS NOT NULL;
  ELSE
    SELECT array_agg(DISTINCT n.category_id ORDER BY n.category_id) INTO ids FROM added n JOIN removed o ON o.id = n.id
    WHERE n.category_id IS NOT NULL AND n.category_id IS DISTINCT FROM o.category_id;
  END IF;
  FOREACH node IN ARRAY coalesce(ids, '{}') LOOP
    PERFORM 1 FROM pim.category c WHERE c.id = node FOR UPDATE;
    IF EXISTS (SELECT 1 FROM pim.category c WHERE c.parent_id = node) THEN
      RAISE EXCEPTION 'seules les feuilles reçoivent des produits (nœud %)', node USING ERRCODE = 'check_violation';
    END IF;
    IF (SELECT count(*) FROM pim.product p WHERE p.category_id = node) > 1000 THEN
      RAISE EXCEPTION 'limite dépassée : 1000 produits par classification' USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  RETURN NULL;
END $$;
CREATE TRIGGER product_category_insert AFTER INSERT ON product
  REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION check_product_category();
CREATE TRIGGER product_category_update AFTER UPDATE ON product
  REFERENCING NEW TABLE AS added OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION check_product_category();

-- Nœuds : pas d'enfant sous un nœud qui contient des produits, pas de boucle.
-- Un nœud déplacé change les ancêtres de tous ses produits : ils sont remis à l'indexation dans la même transaction.
CREATE FUNCTION check_category_tree() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE ids int[]; node int;
BEGIN
  -- Les déplacements passent l'un après l'autre : deux déplacements croisés ne peuvent pas former une boucle.
  PERFORM pg_advisory_xact_lock(hashtext('pim.category_tree'));
  IF TG_OP = 'INSERT' THEN
    SELECT array_agg(DISTINCT n.parent_id ORDER BY n.parent_id) INTO ids FROM added n WHERE n.parent_id IS NOT NULL;
  ELSE
    SELECT array_agg(DISTINCT n.parent_id ORDER BY n.parent_id) INTO ids FROM added n JOIN removed o ON o.id = n.id
    WHERE n.parent_id IS NOT NULL AND n.parent_id IS DISTINCT FROM o.parent_id;
  END IF;
  FOREACH node IN ARRAY coalesce(ids, '{}') LOOP
    PERFORM 1 FROM pim.category c WHERE c.id = node FOR UPDATE;
    IF EXISTS (SELECT 1 FROM pim.product p WHERE p.category_id = node) THEN
      RAISE EXCEPTION 'le nœud % contient des produits : il ne peut pas recevoir de sous-nœud', node
        USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  IF TG_OP = 'UPDATE' THEN
    IF EXISTS (
      WITH RECURSIVE up AS (
        SELECT n.id AS moved, n.parent_id AS ancestor, 1 AS depth FROM added n
        JOIN removed o ON o.id = n.id WHERE n.parent_id IS DISTINCT FROM o.parent_id AND n.parent_id IS NOT NULL
        UNION ALL
        SELECT up.moved, c.parent_id, up.depth + 1 FROM up JOIN pim.category c ON c.id = up.ancestor
        WHERE c.parent_id IS NOT NULL AND up.ancestor <> up.moved AND up.depth < 1000
      )
      SELECT 1 FROM up WHERE ancestor = moved
    ) THEN
      RAISE EXCEPTION 'un nœud ne peut pas être placé sous lui-même ou sous un de ses descendants' USING ERRCODE = 'check_violation';
    END IF;
    INSERT INTO pim.outbox (product_id)
    WITH RECURSIVE moved AS (
      SELECT n.id FROM added n JOIN removed o ON o.id = n.id WHERE n.parent_id IS DISTINCT FROM o.parent_id
      UNION
      SELECT c.id FROM pim.category c JOIN moved m ON c.parent_id = m.id
    )
    SELECT p.id FROM pim.product p JOIN moved m ON p.category_id = m.id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER category_tree_insert AFTER INSERT ON category
  REFERENCING NEW TABLE AS added FOR EACH STATEMENT EXECUTE FUNCTION check_category_tree();
CREATE TRIGGER category_tree_update AFTER UPDATE ON category
  REFERENCING NEW TABLE AS added OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION check_category_tree();

-- Droits par branche. Un profil voit et modifie les produits rangés sous ses branches, sous-nœuds compris.
-- all_categories : accès complet, y compris aux produits non rangés.
CREATE TABLE access_profile (
  id             int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code           text NOT NULL UNIQUE,
  all_categories boolean NOT NULL DEFAULT false
);
CREATE TABLE access_profile_category (
  profile_id  int NOT NULL REFERENCES access_profile ON DELETE CASCADE,
  category_id int NOT NULL REFERENCES category ON DELETE CASCADE,
  PRIMARY KEY (profile_id, category_id)
);
