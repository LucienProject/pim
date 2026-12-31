-- Groupes imbriqués, comme dans l'ancien PIM : chaque groupe peut avoir un parent du même type, sur
-- trois niveaux au plus sous le type (vérifié par src/datamodel.ts, qui reçoit l'arbre entier).
SET search_path = pim;

ALTER TABLE attribute_group ADD COLUMN parent_id int;
ALTER TABLE attribute_group ADD FOREIGN KEY (document_type_id, parent_id)
  REFERENCES attribute_group (document_type_id, id) ON DELETE SET NULL (parent_id);
ALTER TABLE attribute_group ADD CHECK (parent_id <> id);
