-- Modèle enrichi, comme dans l'ancien PIM : listes de valeurs (choix simple et multiple), groupes
-- d'attributs par type, règles de validation, et complétudes nommées (taux de remplissage par langue).
SET search_path = pim;

-- Choix multiple : la valeur est une liste de codes d'option.
ALTER TABLE attribute DROP CONSTRAINT attribute_data_type_check;
ALTER TABLE attribute ADD CONSTRAINT attribute_data_type_check
  CHECK (data_type IN ('text', 'option', 'options', 'number', 'boolean', 'date'));
-- Règles de validation : { maxLength, decimals, min, max }, selon le type de données (src/model.ts).
ALTER TABLE attribute ADD COLUMN rules jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(rules) = 'object');

-- Valeurs autorisées d'un attribut option ou options. Les produits stockent le code : renommer un
-- libellé ne touche aucune fiche ; supprimer une valeur l'efface des fiches en arrière-plan (value_purge).
CREATE TABLE attribute_option (
  id           int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  attribute_id int NOT NULL REFERENCES attribute ON DELETE CASCADE,
  code         text NOT NULL,
  labels       jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(labels) = 'object'),
  position     int NOT NULL DEFAULT 0,
  UNIQUE (attribute_id, code)
);

-- Sections de la fiche, propres à chaque type de document.
CREATE TABLE attribute_group (
  id               int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  document_type_id int NOT NULL REFERENCES document_type ON DELETE CASCADE,
  code             text NOT NULL,
  labels           jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(labels) = 'object'),
  position         int NOT NULL DEFAULT 0,
  UNIQUE (document_type_id, code),
  UNIQUE (document_type_id, id)
);
ALTER TABLE document_type_attribute ADD COLUMN group_id int;
-- Un attribut ne peut être rangé que dans un groupe de son propre type.
ALTER TABLE document_type_attribute ADD FOREIGN KEY (document_type_id, group_id)
  REFERENCES attribute_group (document_type_id, id) ON DELETE SET NULL (group_id);

-- Complétudes : pour un type, une liste d'attributs à remplir (« web », « print »…). Le taux d'un produit
-- se calcule par langue ; un attribut retiré du type sort aussi de ses complétudes.
CREATE TABLE completeness (
  id               int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  document_type_id int NOT NULL REFERENCES document_type ON DELETE CASCADE,
  code             text NOT NULL,
  labels           jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(labels) = 'object'),
  position         int NOT NULL DEFAULT 0,
  UNIQUE (document_type_id, code),
  UNIQUE (id, document_type_id)
);
CREATE TABLE completeness_attribute (
  completeness_id  int NOT NULL,
  document_type_id int NOT NULL,
  attribute_id     int NOT NULL,
  PRIMARY KEY (completeness_id, attribute_id),
  FOREIGN KEY (completeness_id, document_type_id) REFERENCES completeness (id, document_type_id) ON DELETE CASCADE,
  FOREIGN KEY (document_type_id, attribute_id) REFERENCES document_type_attribute ON DELETE CASCADE
);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['attribute_option', 'attribute_group', 'completeness', 'completeness_attribute'] LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON pim.%I
                    FOR EACH STATEMENT EXECUTE FUNCTION bump_model_version()', t || '_model_version', t);
  END LOOP;
END $$;

-- Effacer une valeur de liste : comme retirer un attribut d'un type, mais pour un seul code.
ALTER TABLE value_purge ADD COLUMN option_code text;
ALTER TABLE value_purge DROP CONSTRAINT value_purge_check;
ALTER TABLE value_purge ADD CONSTRAINT value_purge_check
  CHECK ((attribute_id IS NOT NULL AND document_type_id IS NOT NULL AND locale_id IS NULL)
      OR (attribute_id IS NULL AND document_type_id IS NULL AND locale_id IS NOT NULL AND option_code IS NULL));

-- Les attributs option existants acceptaient n'importe quel texte : leurs valeurs actuelles deviennent
-- leur liste. Les options ne se traduisent pas (le libellé, si) : seules les valeurs non traduites comptent.
INSERT INTO attribute_option (attribute_id, code, position)
SELECT a.id, v.code, row_number() OVER (PARTITION BY a.id ORDER BY v.code)
FROM (
  SELECT DISTINCT e.key::int AS attribute_id, e.value #>> '{}' AS code
  FROM (SELECT values FROM product_values WHERE locale_id = 0 UNION ALL SELECT values FROM category_values WHERE locale_id = 0) pv,
       jsonb_each(pv.values) e
  WHERE e.key::int IN (SELECT id FROM attribute WHERE data_type = 'option') AND jsonb_typeof(e.value) = 'string'
) v JOIN attribute a ON a.id = v.attribute_id;
