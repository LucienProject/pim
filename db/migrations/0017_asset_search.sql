-- Recherche des médias sur leurs valeurs d'attributs (filtres « eq » et « in ») : index sur l'inclusion jsonb.
SET search_path = pim;

CREATE INDEX ON asset_values USING gin (values jsonb_path_ops);
