# Prototype PIM

Vérifie qu'un modèle PostgreSQL + Elasticsearch tient les volumes visés, et qu'un canal à nœuds
dynamiques s'exporte avec toute son arborescence.

| Plafond, par client | Valeur | Contrôle |
|---|---|---|
| Produits | 500 000 | Base |
| Produits par type de document | 200 000 | Base |
| Produits par classification | 1 000 | Base (nœud manuel), export (nœud dynamique) |
| Attributs | 10 000 | Base |
| Attributs par type de document | 2 000 | Base |
| Langues | 30 | Base |

## Un client, une base

| Ressource | Nom | Contenu |
|---|---|---|
| Base d'annuaire | `pim` | Table `catalog.tenant` : code du client, base, index, statut, version du schéma |
| Base du client | `pim_t_<code>` | Tout son catalogue ([db/migrations/](db/migrations/)), sans colonne `tenant_id` |
| Index du client | `pim_<code>_products` | Ses produits filtrables |

- **Création** ([src/tenants.ts](src/tenants.ts)) : ligne d'annuaire, base, migrations, index, puis statut
  `active`. Un client inachevé n'est jamais servi, et `drop` sait le nettoyer.
- **Connexion** : seul `pim_app` peut se connecter à une base client (`CONNECT` retiré à `PUBLIC`). Il
  ne possède aucune table et ne peut que lire l'annuaire.
- **Pools** : un pool de 6 connexions par client ouvert et par processus. Au-delà de quelques dizaines
  de clients actifs, il faudra PgBouncer devant PostgreSQL.

## Migrations

Le schéma d'une base client évolue par fichiers numérotés dans [db/migrations/](db/migrations/)
(`0001_initial.sql`, `0002_…`), appliqués dans l'ordre par [src/migrations.ts](src/migrations.ts).

```bash
node src/cli.ts status                   # version de chaque client et migrations en attente
node src/cli.ts migrate                  # tous les clients actifs, 4 à la fois
node src/cli.ts migrate --tenant acme    # un seul client
```

- **Une migration est appliquée en entier ou pas du tout** : elle est enregistrée dans
  `migration.applied`, dans la base du client, au sein de la même transaction.
- **Un client en échec n'arrête pas les autres.** `migrate` les liste et sort en erreur ; il suffit de
  corriger puis de relancer. L'annuaire (`schema_version`) reflète la version réellement atteinte.
- **Une migration appliquée ne se modifie plus** : son empreinte SHA-256 est vérifiée à chaque passage.
  Une base plus récente que le code est aussi refusée.
- **Deux `migrate` simultanés** (deux déploiements) appliquent chaque migration une seule fois.
- **Hors transaction** : une migration qui commence par `-- pim:no-transaction` s'exécute sans
  transaction, pour `CREATE INDEX CONCURRENTLY` sur les grosses tables. Elle doit être rejouable
  (`IF NOT EXISTS`), car un échec peut la laisser à moitié appliquée.
- **Droits** : les nouvelles tables sont ouvertes d'office à `pim_app`. Une table à protéger doit
  retirer ses droits dans sa migration, comme `product_count`.
- **Règles d'écriture** : numéros continus, jamais de modification d'une migration publiée, et des
  changements compatibles avec le code déjà déployé (ajouter une colonne, puis l'utiliser ; ne la
  supprimer qu'une version plus tard), car les clients sont migrés l'un après l'autre.

## Arborescence interne

Une seule arborescence par client ([db/migrations/0002_categories.sql](db/migrations/0002_categories.sql)),
distincte des canaux, avec les règles de l'ancien PIM :

| Règle | Garantie par |
|---|---|
| Un produit occupe au plus un nœud | La colonne `product.category_id` |
| Seules les feuilles reçoivent des produits | Déclencheurs, dans les deux sens (produit rangé, sous-nœud ajouté) |
| 1 000 produits au plus par nœud | Déclencheur, avec verrou sur le nœud |
| Pas de boucle | Déclencheur ; les déplacements passent l'un après l'autre |
| Pas de suppression d'un nœud occupé | Clés étrangères `RESTRICT` : rien ne disparaît en cascade |
| Nœuds manuels uniquement | Pas de filtre sur un nœud interne : les filtres restent aux canaux |

- **Indexation** : chaque produit porte dans Elasticsearch son nœud et tous ses ancêtres. Filtrer une
  branche inclut donc ses sous-nœuds, en une seule clause. Déplacer un nœud remet tous les produits de
  sa branche dans l'outbox, dans la même transaction.
- **Canaux** : le filtre `{ "category": <id> }` reprend une branche interne dans un nœud de canal.
- **Attributs des nœuds** : un nœud a un type de document de nature `category`, avec ses attributs
  propres (`updateCategory`). Une clé étrangère empêche de mélanger types de produit et types de nœud.
- **Droits par branche** ([src/access.ts](src/access.ts)) : un profil (`access_profile`) voit et modifie
  les produits rangés sous ses branches. Les produits non rangés sont réservés aux profils à accès
  complet (`all_categories`). La recherche ([src/search.ts](src/search.ts)) ajoute la clause du profil,
  et les écritures (`updateProduct`, `classifyProduct`, `deleteProduct`) la vérifient.
- **Ranger un produit** : `classifyProduct`, qui inscrit l'ancien et le nouveau chemin dans l'historique.

## Démarrer

Il faut Docker et Node 24 ou plus. Node exécute TypeScript directement, sans compilation.

```bash
npm install
npm run up                                          # PostgreSQL (54329) et Elasticsearch (59200)
npm test                                            # annuaire, bases et index préfixés pimtest
node src/cli.ts seed --products 10000 --locales 2   # supprime, recrée et remplit le client « demo »
node src/cli.ts index
node src/cli.ts export --out exports/web.zip
node src/bench.ts                                   # temps de réponse unitaires
node src/cli.ts create --tenant acme                # client vide : base pim_t_acme, index pim_acme_products
node src/cli.ts drop --tenant acme                  # supprime sa base, son index et son entrée d'annuaire
```

Toutes les commandes acceptent `--tenant <code>` (par défaut `demo`).

`docker compose down -v` arrête les services et supprime les données.

## Contenu de l'export

| Fichier | Contenu |
|---|---|
| `arborescence.csv` | Tous les nœuds, y compris vides : parent, chemin, position, libellés, nombre de produits |
| `affectations.csv` | Nœud, produit, position, origine. Affectations directes : un parent n'inclut pas ses enfants |
| `produits_<type>.jsonl` ou `.csv` | Chaque produit une seule fois, avec le chemin de son nœud interne (`category`), langue de repli appliquée |
| `differentiel.csv` | Dès le deuxième export : produits ajoutés, retirés ou modifiés |

Options : `--format jsonl|csv`, `--lang fr_FR,en_US`, `--attributes name,color`.

## Choix de conception

- **Une ligne par produit et par langue** (`product_values`), plus une ligne `locale_id = 0` pour les
  valeurs non traduites. Seules les valeurs remplies sont stockées.
- **Identifiants d'attribut dans les valeurs et les filtres** : renommer un code ne réécrit aucun produit.
- **Un seul champ Elasticsearch** (`f`, type `flattened`) pour tous les attributs et toutes les langues.
  Les nombres y sont encodés en chaînes triables, ce qui permet les intervalles.
- **Outbox** écrite dans la même transaction que le produit. L'index se reconstruit à tout moment.
- **Export depuis une transaction figée** : l'export attend que l'index ait rattrapé ce que voit la
  transaction, puis arbre, affectations et valeurs viennent du même instant.
- **Un filtre invalide bloque l'export**, car un nœud vidé par erreur retirerait des produits du canal.
- **Plafond de 1 000 produits par classification** : il porte sur les affectations directes, sans les
  sous-nœuds. Un nœud dynamique qui le dépasse bloque l'export, avec la liste des nœuds en cause ;
  rien n'est tronqué en silence.
- **Type d'un produit définitif** : le changer contournerait les compteurs par type.
- **Une base par client** plutôt qu'une base commune : isolation sans RLS, et sauvegarde,
  restauration, déplacement ou suppression d'un client à part.

## Limites connues

- Un produit modifié pendant la photo peut être mal affecté. Le rapport compte ceux qui ont été
  trouvés par un filtre (`changedDuringExport`), pas ceux qui viennent d'en sortir.
- Un export interrompu repart de zéro.
- L'annuaire lui-même (`db/catalog.sql`) n'est pas versionné : il se met à jour par instructions
  idempotentes, ce qui suffit tant qu'il reste une seule table.
- Rendre un attribut filtrable ou changer une langue de repli demande une réindexation complète.
- Il n'y a pas encore d'utilisateurs : l'appelant choisit le profil d'accès. Aucune interface ne crée
  ni ne déplace de nœud ; le prototype passe par SQL.
- Les attributs des nœuds n'ont pas d'historique, et les médias attachés aux nœuds (comme dans l'ancien
  PIM) attendent la gestion des médias.
- La recherche plein texte, l'Excel à plat, l'API HTTP et l'interface ne sont pas faits.
- Les données sont synthétiques : 100 attributs remplis par produit, dont 20 traduits.

## Mesures

### Maximum : 500 000 produits × 30 langues

Relevé le 30 décembre 2026 sur Linux (24 cœurs, 64 Go de RAM, SSD NVMe), avec les réglages de
`docker-compose.yml` inchangés (PostgreSQL `shared_buffers=256MB`, Elasticsearch 768 Mo de tas),
avec une base et un index dédiés au client mesuré.

| | Résultat |
|---|---|
| Lignes de valeurs | 15,5 millions |
| Taille de `product_values` | 14 Go |
| Index Elasticsearch | 1,5 Go |
| Génération des données | 106 s |
| Indexation complète | 87 s (1 Go de mémoire au maximum) |
| Export JSONL, tous les attributs, 2 langues | 70 s, dont 6 s de photo (515 Mo, 423 Mo de mémoire) |
| Export CSV, 5 attributs, 2 langues, différentiel | 54 s, dont 6 s de photo (16 Mo) |
| Contenu d'un nœud dynamique, médiane / p95 | 1,7 / 3,0 ms |
| Lecture d'une fiche, 2 langues, médiane / p95 | 0,2 / 0,4 ms |
| Modification d'une fiche, médiane / p95 | 6,0 / 11,2 ms |
| 1 000 modifications réindexées | 0,5 s |

Le canal exporté compte 1 211 nœuds et 501 354 affectations. Le différentiel détecte bien les
1 000 produits modifiés entre les deux exports. Les temps sont les mêmes qu'avec l'ancienne base
commune ; sans `tenant_id`, les tables sont un peu plus petites (`product_values` 15 → 14 Go).

Remesuré après l'ajout de l'arborescence interne (déclencheurs, ancêtres indexés) : temps unitaires
identiques ou meilleurs (nœud dynamique 1,6 ms, modification 6,1 ms en médiane), indexation 89 s.
Les exports ont pris 48 s et 26 s au lieu de 70 s et 54 s, sans changement de leur code : écart de
cache disque probable, à ne pas compter comme un gain.

**À relativiser :** la machine garde en cache disque l'essentiel des 15 Go de valeurs, ce qui
explique les lectures sous la milliseconde. Une base managée avec moins de RAM que de données
sera plus lente sur les fiches peu consultées. Avec une base par client, un client au maximum
représente environ 14 Go de valeurs : c'est ce volume qui dimensionne sa base.

### Premières mesures (Mac 8 Go)

Relevées le même jour sur un Mac 8 Go dont la mémoire était saturée : à lire comme des
ordres de grandeur plutôt pessimistes.

| | 500 000 produits × 2 langues | 100 000 produits × 30 langues |
|---|---|---|
| Lignes de valeurs | 1,5 million | 3,1 millions |
| Taille de `product_values` | 2,0 Go | 3,1 Go |
| Indexation complète | 179 s | 166 s |
| Export JSONL, tous les attributs, 2 langues | 143 s | 38 s |
| Export CSV, 5 attributs, 2 langues | 78 s | non remesuré |
| Contenu d'un nœud dynamique, médiane / p95 | 12 / 21 ms | 14 / 34 ms |
| Lecture d'une fiche, 2 langues, médiane / p95 | 2 / 4 ms | 2 / 4 ms |
| Modification d'une fiche, médiane / p95 | 17 / 29 ms | 14 / 25 ms |

Mémoire du processus d'export : 242 Mo au maximum. Le premier canal compte 1 211 nœuds, le second 31
(mesuré avant l'ajout du plafond de 1 000 produits par classification).

Pour rejouer la mesure maximale (environ 16 Go pour les valeurs, 40 Go libres au total) :

```bash
scripts/mesures.sh 500000 30    # efface la base du prototype
```
