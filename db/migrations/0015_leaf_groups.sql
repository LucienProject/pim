-- Comme dans l'ancien PIM (EavAttributeGroup::LEAF_LEVEL = 3) : un attribut ne se range que dans un groupe de
-- niveau 3 exactement sous le type (par exemple onglet › section › bloc) ; il peut aussi rester sans groupe.
-- src/datamodel.ts le vérifie avec des messages clairs ; ce déclencheur, vérifié à la validation de la
-- transaction, le garantit quel que soit le chemin (groupe déplacé, groupe parent supprimé…).
SET search_path = pim;

-- Profondeur d'un groupe sous le type : 1 pour un groupe sans parent.
CREATE FUNCTION attribute_group_depth(group_id int) RETURNS int LANGUAGE sql STABLE AS $$
  WITH RECURSIVE up AS (SELECT id, parent_id, 1 AS depth FROM pim.attribute_group WHERE id = group_id
                        UNION ALL SELECT g.id, g.parent_id, up.depth + 1 FROM pim.attribute_group g JOIN up ON g.id = up.parent_id WHERE up.depth < 10)
  SELECT max(depth) FROM up
$$;

-- Les attributs déjà rangés ailleurs qu'au niveau 3 deviennent sans groupe.
DO $$ DECLARE n int; BEGIN
  UPDATE document_type_attribute SET group_id = NULL WHERE group_id IS NOT NULL AND attribute_group_depth(group_id) <> 3;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 0 THEN RAISE NOTICE '% attribut(s) rangé(s) hors du niveau 3 : désormais sans groupe', n; END IF;
END $$;

CREATE FUNCTION check_leaf_groups() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE bad record;
BEGIN
  SELECT a.code AS attribute, g.code AS grp, attribute_group_depth(g.id) AS depth INTO bad
  FROM document_type_attribute l JOIN attribute_group g ON g.id = l.group_id JOIN attribute a ON a.id = l.attribute_id
  WHERE l.document_type_id = NEW.document_type_id AND attribute_group_depth(g.id) <> 3 LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'attribut « % » : le groupe « % » est au niveau %, un attribut ne se range que dans un groupe de niveau 3', bad.attribute, bad.grp, bad.depth
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER document_type_attribute_leaf_group AFTER INSERT OR UPDATE OF group_id ON document_type_attribute
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.group_id IS NOT NULL) EXECUTE FUNCTION check_leaf_groups();
CREATE CONSTRAINT TRIGGER attribute_group_leaf_group AFTER UPDATE OF parent_id ON attribute_group
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_leaf_groups();
