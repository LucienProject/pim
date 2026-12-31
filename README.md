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
| Variantes (en plus des produits) | 500 000 | Base |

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

## API

NestJS sur Fastify ([src/api/](src/api/)), compilée vers `dist/` car NestJS a besoin des décorateurs.
Le code métier reste dans `src/` et l'API n'en est qu'une façade : elle ne manipule que des **codes**
(`color`, `fr_FR`, `shoes_1`), jamais d'identifiants internes.

```bash
node src/cli.ts token --name demo                          # jeton à accès complet, affiché une seule fois
node src/cli.ts token --name vendeur --profile chaussures  # jeton limité aux branches d'un profil
npm run api                                                # http://127.0.0.1:3000/v1
curl -H "Authorization: Bearer pim_…" localhost:3000/v1/products/SKU-00000005
```

| Route | Rôle |
|---|---|
| `GET /v1/health`, `GET /v1/openapi.json` | Santé du service et description OpenAPI 3.1, sans jeton |
| `GET /v1/locales`, `/document-types`, `/document-types/:code`, `/attributes`, `/attributes/:code`, `/channels` | Modèle de données (attributs par pages) et canaux |
| `POST/PATCH/DELETE` sur `/v1/locales`, `/v1/document-types`, `/v1/attributes`, et `GET /v1/purges` | Édition du modèle (voir plus bas) et effacements de valeurs en cours |
| `GET/PATCH/DELETE /v1/products/:code`, `POST /v1/products` | Fiche produit : valeurs, traductions, nœud interne |
| `POST /v1/products/search` | Filtre écrit avec des codes, pages de 1 000 au plus (`next` → `after`) |
| `GET/POST /v1/categories`, `GET/PATCH/DELETE /v1/categories/:code` | Arborescence interne et attributs des nœuds |
| `POST /v1/channels/:code/exports` | Lance un export de canal (202), sans attendre |
| `GET /v1/exports`, `GET /v1/exports/:id`, `GET /v1/exports/:id/file` | Exports récents, suivi, puis archive ZIP |

- **Authentification** : un utilisateur du navigateur par cookie de session, une intégration par jeton
  d'API (`Authorization: Bearer pim_…`). Voir « Utilisateurs » plus bas.
- **Jetons** : chaque jeton ouvre un client, avec ou sans profil d'accès ; seule son empreinte SHA-256
  est gardée dans l'annuaire (`catalog.api_token`). Sans profil, un jeton a le rôle admin ; avec un
  profil, le rôle éditeur. Un administrateur les crée et les révoque dans l'interface, ou `token` et
  `revoke --name …` en ligne de commande.
- **Droits** : un produit hors des branches du profil répond 404, pour ne pas révéler qu'il existe ;
  déplacer un produit vers une branche interdite répond 403. Arborescence (écriture), modèle, imports,
  exports et utilisateurs sont réservés au rôle admin ; un lecteur ne peut rien écrire.
- **Écritures concurrentes** : `PATCH` accepte la `version` lue ; si le produit a changé depuis, 409.
- **Erreurs** : toujours `{ "error": { "status", "message" } }`. 422 pour une valeur ou une règle refusée
  (y compris celles vérifiées en base : feuilles, plafonds, boucles), 409 pour un doublon ou un élément
  encore utilisé, 404 introuvable, 403 interdit, 401 non authentifié, 429 trop de tentatives.
- **Exports et imports** : l'API les enregistre « en attente » (202) et les dépose dans la file ; le
  worker les exécute (voir « Worker »). Archives dans `exports/<client>/`.
- **Indexation** ([src/indexer.ts](src/indexer.ts)) : toute écriture réussie relance, après la réponse,
  l'indexation des entrées de l'outbox du client. Les appels rapprochés se regroupent (une passe en cours
  est relancée à sa fin, jamais doublée), le modèle est relu à chaque lot, et une passe se termine par un
  rafraîchissement de l'index. Les imports et les purges indexent au fil de l'eau. Un balayage toutes les
  10 s (`PIM_SWEEP_MS`) rattrape les écritures faites hors du processus (CLI, autre instance, arrêt
  brutal) : l'outbox garde ses entrées tant qu'elles ne sont pas indexées. Sur le client de 500 000
  produits, une modification est trouvée par la recherche 14 ms après l'envoi du `PATCH` (médiane ;
  p95 20 ms, maximum 82 ms), et le `PATCH` lui-même ne ralentit pas (4 ms).

Mesuré sur le client de 500 000 produits × 30 langues, serveur HTTP réel, appels successifs :

| Appel | Médiane | p95 |
|---|---|---|
| `GET /products/:code` | 1,6 ms | 2,3 ms |
| `POST /products/search` (branche + couleur, 50 résultats) | 2,3 ms | 3,6 ms |
| `PATCH /products/:code` (une valeur) | 2,4 ms | 2,8 ms |

Sans cache du modèle, ces appels prenaient 7 à 9 ms (relecture des 10 000 attributs à chaque requête).

- **Cache du modèle** ([src/model.ts](src/model.ts)) : langues, attributs, types et nœuds sont gardés en
  mémoire par client. Chaque écriture de ces tables avance un compteur en base (`model_version`, par
  déclencheur) ; une requête lit ce compteur et ne recharge le modèle que s'il a changé. Plusieurs
  processus d'API restent donc cohérents, et un modèle lu dans une transaction annulée n'est jamais
  resservi (la clé inclut la transaction auteur du compteur).
- **OpenAPI** : `GET /v1/openapi.json`, produit depuis les schémas zod des requêtes et des réponses
  ([src/api/openapi.ts](src/api/openapi.ts)). Les tests vérifient que chaque route du serveur y figure (et
  inversement), et que chaque réponse reçue respecte le schéma annoncé pour son statut.

## Utilisateurs

Comptes, sessions et invitations vivent dans l'annuaire ([db/catalog.sql](db/catalog.sql)) ; le code est
dans [src/users.ts](src/users.ts). Un compte peut appartenir à plusieurs espaces (clients), avec un rôle
dans chacun.

| Rôle | Droits |
|---|---|
| Admin | Tout : fiches, arborescence, modèle, imports, exports, membres, profils d'accès, jetons d'API |
| Éditeur | Lit et modifie les fiches produit, éventuellement limité à des branches par un profil d'accès |
| Lecteur | Consulte seulement, éventuellement limité à des branches ; gère son propre mot de passe |

- **Inscription libre** (`POST /v1/auth/signup`) : crée l'espace (base, migrations, index) et son premier
  administrateur, puis ouvre la session. Le code technique de l'espace est tiré du nom de la société
  (`Maison Dupont & Fils` → `maison_dupont_fils`, puis `_2`…). Un email déjà inscrit est refusé : il faut
  se connecter, puis être invité.
- **Invitations** : un admin invite par email, avec un rôle et un profil. Le lien (7 jours, usage unique)
  part par email et lui est aussi rendu pour qu'il le transmette. Sans compte, la personne choisit son nom
  et son mot de passe ; avec un compte, son mot de passe le prouve, et l'espace s'ajoute à ses espaces.
- **Sessions** : jeton aléatoire dans un cookie `HttpOnly`, `SameSite=Lax` (`Secure` dès que
  `PIM_APP_URL` est en HTTPS) ; seule son empreinte est gardée. 14 jours, prolongés à l'usage. Une
  session ouvre un espace : elle tombe d'elle-même si le membre est retiré, et un changement de rôle ou de
  profil s'applique tout de suite. Changer d'espace remplace la session.
- **CSRF** : une écriture faite avec le cookie doit porter l'en-tête `x-pim-csrf: 1`, qu'un autre site ne
  peut pas poser (l'interface l'ajoute à chaque appel).
- **Mots de passe** : scrypt (N = 2¹⁵), sel aléatoire, 10 caractères au moins. Un email inconnu et un
  mot de passe faux donnent la même réponse, dans le même temps. Changer son mot de passe ferme ses
  autres sessions ; la réinitialisation par lien (1 heure, usage unique) les ferme toutes.
- **Limites de débit** : 10 échecs de connexion par email en 15 minutes, 5 inscriptions et 5 demandes de
  réinitialisation par adresse IP et par heure (429).
- **Garde-fous** : un espace garde toujours au moins un administrateur ; un admin n'a pas de profil ;
  un profil porté par un membre, une invitation ou un jeton ne se supprime pas.
- **Historique** : les modifications d'un utilisateur portent son email comme auteur.
- **Emails** : écrits dans `catalog.mail_outbox` et journalisés hors production ; rien ne les envoie
  encore. `node src/cli.ts mails` affiche les derniers.

```bash
node src/cli.ts admin --tenant demo --email moi@exemple.fr --name Moi   # administrateur d'un espace existant
node src/cli.ts admin --tenant demo --email moi@exemple.fr --reset      # nouveau mot de passe, affiché une fois
node src/cli.ts mails                                                   # derniers emails (invitations, réinitialisations)
```

## Édition du modèle de données

Langues, attributs et types de document se créent, se modifient et se suppriment par l'API
([src/datamodel.ts](src/datamodel.ts)), réservée au rôle admin, et par l'écran « Modèle ».

- **Libellés traduits** sur les attributs et les types, par code de langue (`{ "fr_FR": "Couleur" }`).
  Une langue inconnue est refusée ; un libellé vide est retiré.
- **Codes** : lettres, chiffres et `_`, uniques sans tenir compte de la casse. `code`, `type`,
  `category`, `parent`, `position`, `active`, `label` et `ignore` sont réservés par l'import.
- **Figé après création** : le code, le type de données et le caractère traduit d'un attribut.
  Les changer réinterpréterait les valeurs existantes ; on crée un nouvel attribut, puis on reprend les
  valeurs par import. Rendre un attribut filtrable (ou non) réindexe les produits des types qui le portent.
- **Types** : `PATCH` reçoit la liste complète et ordonnée des attributs. Un nouvel attribut est ajouté,
  un absent est retiré, l'ordre est celui de la fiche. Un type ne se supprime que sans produit ni nœud.
- **Langues** : une seule langue de repli, sans chaîne (une langue de repli n'en a pas elle-même),
  comme l'appliquent la lecture et les exports. Supprimer une langue retire aussi ses libellés et le
  repli des langues qui s'y reportaient.
- **Filtres de canal** : un attribut, une langue ou un type utilisé par le filtre d'un nœud de canal ne
  peut pas être supprimé (409, avec les nœuds concernés), sans quoi l'export échouerait.
- **Identifiants jamais réutilisés** (identités PostgreSQL) : une valeur encore en base le temps de son
  effacement ne peut pas être rattachée à un nouvel attribut ou à une nouvelle langue.
- Les modifications du modèle sont sérialisées par client (verrou consultatif), et le cache du modèle
  suit par le compteur `model_version`.

**Effacement des valeurs** ([src/purge.ts](src/purge.ts)). Retirer un attribut d'un type (ou le supprimer)
et supprimer une langue changent le modèle tout de suite : la valeur n'est plus ni lue, ni écrite, ni
exportée. Les valeurs elles-mêmes partent ensuite, en arrière-plan, par lots de 1 000 produits verrouillés
dans le même ordre qu'une écriture. Chaque produit modifié change de version (l'export différentiel le
reprend), reçoit une entrée d'historique (auteur `modèle`, avec les valeurs effacées) et passe par
l'outbox. Le worker les traite ; la file `value_purge` garde un curseur, si bien qu'une purge interrompue
reprend là où elle s'était arrêtée (ou par `node src/cli.ts purge --tenant …`). Un attribut ne peut pas revenir dans un type tant que
l'effacement de ses anciennes valeurs n'est pas fini (409).

Mesuré sur le client de 500 000 produits × 30 langues : retirer `name` (traduit, 30 langues) du type
`shoes` modifie le modèle aussitôt, puis efface ses valeurs sur 200 000 produits en 86 s et les réindexe
en 66 s. Les fiches restent modifiables pendant ce temps.

## Modèle enrichi

Comme dans l'ancien PIM : listes de valeurs, groupes d'attributs, règles de validation et complétudes
(migration [0007_rich_model.sql](db/migrations/0007_rich_model.sql)).

- **Listes de valeurs** : un attribut `option` (choix simple) ou `options` (choix multiple) n'accepte que
  les codes de sa liste. Chaque valeur a un code fixe, des libellés traduits et une position
  (`/v1/attributes/:code/options`). Les fiches stockent le code : renommer un libellé ne touche aucune
  fiche ; supprimer une valeur l'efface des fiches en arrière-plan (comme un attribut retiré), et la
  valeur ne peut pas revenir avant la fin de l'effacement. Une liste ne se traduit pas : ce sont les
  libellés de ses valeurs qui le sont. Chaque valeur a aussi une description par langue (migration 0013),
  comme le value_description de l'ancien PIM.
- **Choix multiple** : la valeur est une liste de codes (`["cuir", "coton"]`), sans doublon ; une liste
  vide efface la valeur. Dans l'index, chaque code est indexé : le filtre `eq` trouve les produits qui
  ont ce code parmi les leurs. Dans les CSV, les codes sont séparés par `|`, à l'export comme à l'import.
- **Import** : une cellule de liste peut porter le code ou le libellé (`Rouge` pour `red`), sans tenir
  compte de la casse.
- **Règles de validation** : longueur maximale d'un texte ; minimum, maximum et décimales d'un nombre ;
  bornes d'une date. Vérifiées par l'API et l'import ; une nouvelle règle vaut pour les écritures
  suivantes, sans revérifier les valeurs déjà saisies.
- **Groupes** : sections nommées et ordonnées de chaque type, imbriquées sur trois niveaux au plus sous
  le type, comme dans l'ancien PIM (migration 0008). Comme lui (`LEAF_LEVEL = 3`), un attribut ne se range
  que dans un groupe de niveau 3 exactement (par exemple onglet › section › bloc), ou reste sans groupe
  (migration 0015) : l'API refuse le reste avec la liste des attributs fautifs, y compris quand on déplace un
  groupe ou supprime son parent, et la base le garantit à la validation. La fiche s'affiche par groupes et
  sous-groupes. Supprimer un groupe laisse ses attributs sans groupe ; dans l'écran Modèle, ses sous-groupes
  remontent d'un niveau, et les attributs qui ne sont plus au niveau 3 repartent sans groupe (signalé avant
  l'enregistrement).
- **Complétudes** : pour un type, des listes nommées d'attributs à remplir (« web », « print »…), et un
  nombre minimal de liens par type de lien (« 2 visuels »). Chaque attribut et chaque exigence de liens
  compte pour un élément. Chaque produit reçoit un taux par complétude et par langue (une valeur traduite
  compte avec sa langue de repli), rendu avec ce qui manque (`GET /products/:code`), indexé, et filtrable :
  `{ "completeness": "web", "type": "shoes", "locale": "fr_FR", "min": 100 }`. Modifier une complétude,
  retirer l'un de ses attributs ou ajouter une langue réindexe les produits du type.

Les attributs `option` existants acceptaient du texte libre : la migration fait de leurs valeurs
actuelles leur liste (12 s sur le client de 500 000 produits : 17 900 valeurs pour 1 472 attributs).

## Médias et liens

Comme les assets et les liens de l'ancien PIM (migration [0009_links_media.sql](db/migrations/0009_links_media.sql),
[src/media.ts](src/media.ts)).

- **Médiathèque** (`/v1/media`) : un fichier envoyé tel quel (corps brut, `?name=`), rangé sur disque
  (`media/<client>/<code>/`, `PIM_MEDIA`). Sont gardés : nom affiché, nom du fichier, type réel (lu
  dans les premiers octets, pas dans ce que déclare l'envoi), taille, empreinte SHA-256, dimensions. Le
  code est tiré du nom du fichier (`Visuel Été.png` → `visuel-ete`).
- **Vignettes** : le worker (tâche `media`) en fait deux, en WebP (200 et 800 px, proportions gardées) ;
  le média reste `processing` jusque-là, et passe `failed` si l'image est illisible.
- **Fichier servi sans risque** : `nosniff` et une politique de sécurité qui neutralise un SVG piégé.
- **Droits** : tout utilisateur consulte, administrateurs et éditeurs ajoutent et modifient, seuls les
  administrateurs suppriment. Supprimer un média le retire des fiches qui le liaient.
- **Types de média et attributs** (migration 0014), comme les assets de l'ancien PIM : un type de nature
  `asset` porte des attributs et des groupes. Un média reçoit un type (à l'envoi, `?type=`, ou ensuite) et
  des valeurs (`values`, `translations` de `PATCH /v1/media/:code`), contrôlées comme celles d'une fiche.
  Changer de type retire les valeurs des attributs que le nouveau type ne porte pas ; un attribut retiré du
  type quitte ses médias en arrière-plan.
- **Liens portés par les médias** (migration 0016), comme dans l'ancien PIM : un type de média définit des types
  de lien, vers des médias ou des produits ; un média porte les liens de son type (`links` de `GET/PATCH
  /v1/media/:code`), avec les contrôles des fiches (cibles, nombre, doublons, pas de lien vers soi-même). Un
  changement de type retire les liens de l'ancien type ; un média ou un produit supprimé quitte les liens.
  Dans l'export d'un canal, `medias.csv` porte une colonne `link[<type>]` par type de lien des types de média.
- **Arbre des médias** (`/v1/media-folders`), comme le catalogue des médias de l'ancien PIM : un arbre
  distinct de l'arborescence des produits. Un média occupe au plus un nœud (`?folder=` à l'envoi, `folder`
  ensuite) ; un nœud qui range des médias ou des sous-nœuds ne se supprime pas ; les boucles sont refusées.
- **Étiquettes** : saisies (`tags`, en minuscules, 100 au plus), ou posées par un étiqueteur automatique avec
  un taux de confiance (`autoTags`), comme le faisait Azure Vision dans l'ancien PIM. Aucun étiqueteur n'est
  branché : le PIM tourne sans service externe ; `setAssetTagger()` ([src/media.ts](src/media.ts)) en accueille
  un, que le worker appelle sur chaque image. Une étiquette saisie l'emporte sur la même automatique.
- **Recherche des médias** (`GET /v1/media`) : nom, code, fichier ou étiquette ; filtres par branche de
  l'arbre (sous-nœuds compris, `-` = non rangés), étiquettes (toutes requises) et type (`-` = sans type).
  Sur 200 000 médias : 1 à 30 ms par page de 60, filtres compris. `POST /v1/media/search` filtre aussi sur les
  valeurs d'attributs, avec la syntaxe de la recherche des produits (`attr` en `eq`, `in`, `between`, `exists` ;
  `all`, `any`, `not`), traduite en SQL ([src/media-filter.ts](src/media-filter.ts), migration 0017) : de 3 à 130 ms
  sur 200 000 médias. L'écran Médias propose un filtre « égal à » ou « renseigné » sur un attribut.
- **Export des médias** (`GET /v1/media/export?format=csv|xlsx`, mêmes filtres que la liste, et `filter` en JSON
  pour les valeurs ; bouton « Exporter »
  de l'écran Médias) : au format de leur import, le fichier de chaque média désigné par son URL dans ce PIM
  (`PIM_PUBLIC_URL`, par défaut `http://localhost:<PORT>`). L'import reconnaît ces URL et relit le fichier sur
  place, sans téléchargement : l'export se réimporte sans rien changer, et l'URL d'un autre média du client en
  recopie le fichier. Dans l'export d'un canal, `medias.csv`
  donne aussi le nœud, le type et les étiquettes de chaque média.
- **Types de lien**, définis par type de document : vers des médias, ou vers des produits (d'un type
  donné, ou de tous), avec un nombre maximal facultatif. Supprimer un type de lien retire ses liens des
  fiches ; sa cible ne change plus une fois des liens posés.
- **Liens sur les fiches** (`links` de `GET/POST/PATCH /products`) : par type de lien, la liste ordonnée
  des codes liés ; une liste remplace celle du type, les autres ne changent pas. Cibles vérifiées
  (existence, type, nombre, pas de doublon, pas de lien vers soi-même ; un produit hors des branches du
  profil est introuvable). Un changement de liens est une modification du produit : nouvelle version,
  historique, réindexation. Supprimer un produit ou un média retire les liens qui y menaient, de même.
- **Liens sur les nœuds** (migration 0010), comme sur les classifications de l'ancien PIM : un nœud typé
  porte les liens des types de lien de son type (bannière de rayon, produits mis en vitrine), avec les
  mêmes contrôles (`links` de `GET/PATCH /categories/:code`). Un nœud qui change de type perd les liens
  de l'ancien type.
- **Liens sur les valeurs de liste** (migration 0012), comme les liens « eav_value » de l'ancien PIM
  (échantillon de couleur, pictogramme de matière, produits associés à une valeur) : un type de nature
  `value` ne porte que des types de lien ; un attribut liste le désigne (`valueType`), et chacune de ses
  valeurs porte alors ces liens, avec les mêmes contrôles (`links` de `GET/POST/PATCH
  /attributes/:code/options`). Dans l'ancien PIM, ces types de lien valent pour toutes les listes ; ici,
  un même type de valeur peut servir à toutes, ou à une seule. Changer le type de valeur d'une liste
  retire les liens de ses valeurs ; supprimer une valeur, un média ou un produit retire les liens concernés.
- **Import des liens** : une colonne `link[<type>]` (comme dans nos exports) porte les codes liés,
  séparés par `|` ; elle remplace les liens de ce type. Une cellule vide est ignorée, sauf avec l'option
  « effacer ». Chaque ligne est contrôlée (type de lien du type, cibles existantes et du bon type, nombre,
  doublons, lien vers soi-même) ; un produit lié doit exister ou être créé dans le même lot. Des liens
  identiques ne comptent pas comme une modification. Même chose pour l'import de l'arborescence.
- **Export** : les liens de chaque produit (champ `links` en JSONL, colonnes `link[<type>]` en CSV), et
  `medias.csv`, la description des médias liés ; les fichiers eux-mêmes se téléchargent par l'API. Un
  export CSV se réimporte avec ses liens, sans rien changer.

## Variantes

Comme les SKU de l'ancien PIM (migration [0011_variants.sql](db/migrations/0011_variants.sql)) : une
variante est un objet à part, de son propre type de document, rattaché à un produit.

- **Types** : un type de document de nature `variant` a ses attributs, groupes, règles, complétudes et
  types de lien, comme un type de produit. Un type de produit accepte des variantes d'**un** type de
  variante (`variantType`), qui ne change plus une fois des variantes créées. L'ancien PIM n'impose pas
  ce type unique ; ici, il permet d'afficher les variantes d'un produit en tableau.
- **Stockage** : les variantes vivent dans la table `product`, avec `parent_id`, `position` et
  `active`. Valeurs, historique, versions, indexation, liens et effacements en arrière-plan leur
  servent tels quels. La base garantit que le parent est un produit (jamais une variante), que le type
  de la variante est celui que le parent accepte, et qu'une variante n'est pas rangée dans
  l'arborescence. Produits et variantes partagent les mêmes codes.
- **Droits** : ceux du produit parent. Ses variantes sont réindexées quand il change de nœud.
- **API** : une variante se crée par `POST /products` avec `parent` (le type est déduit), et se lit
  ou se modifie comme un produit (`parent`, `position`, `active` dans la fiche ; `variants` donne le
  nombre de variantes d'un produit). `PATCH` avec `parent` la rattache à un autre produit, en dernière
  position. `GET /products/:code/variants` les liste dans l'ordre, par pages de 500 au plus ;
  `PUT /products/:code/variants/order` place en tête celles qu'on donne. Supprimer un produit supprime
  ses variantes (et retire les liens qui y menaient).
- **Recherche** : produits par défaut ; `kind: "variant"` ou `"all"` pour les variantes.
- **Liens** : un type de lien vers des produits peut viser un type de variante.
- **Import** : colonnes `parent` (code du produit) et `active`. Un produit créé plus haut dans le même
  lot peut recevoir des variantes ; une ligne fautive (parent inconnu, variante de variante, type qui
  n'accepte pas de variantes…) est refusée seule.
- **Export** : les variantes des produits exportés suivent, dans un fichier `variantes_<type>` par type
  de variante, avec `parent`, `position` et `active` à la place du nœud. Les classifications des
  canaux ne reçoivent que des produits. L'export CSV des variantes se réimporte sans rien changer.

Mesuré sur le client de 500 000 produits, avec 500 000 variantes (5 sur chacune de 100 000 chaussures) :

| Opération | Durée |
|---|---|
| Migration 0011 (500 000 produits) | 1,4 s |
| Import des 500 000 variantes, puis leur indexation | 42 s, puis 24 s |
| Lecture d'un produit, liste de ses variantes | 1 ms, 1 ms (médianes) |
| Recherche des variantes d'un type | 6 ms |
| Création d'une variante ; suppression d'un produit et de ses 5 variantes | 2 ms ; 5 ms |
| Export du canal (500 000 produits + 500 000 variantes, 2 langues) | 45 s (37 s pour les fichiers, contre 34 à 40 s sans variantes) |

## Worker

Exports, imports et effacements de valeurs ne tournent plus dans l'API : elle les dépose dans une file,
et un ou plusieurs workers les traitent ([src/worker.ts](src/worker.ts), [src/queue.ts](src/queue.ts)).

```bash
npm run worker                     # ou node src/cli.ts worker ; plusieurs peuvent tourner en même temps
PIM_WORKER=inline npm run api      # développement : un worker dans le processus de l'API
```

- **File** : table `catalog.job` de l'annuaire, sans dépendance de plus. Un worker prend la plus
  ancienne tâche prête avec `FOR UPDATE SKIP LOCKED`, et l'API le réveille par `NOTIFY` (sinon il
  relève la file toutes les 5 s).
- **Bail** : une tâche prise est louée 60 s (`PIM_JOB_LEASE_SECONDS`), bail renouvelé tous les tiers de
  cette durée. Si le worker disparaît (arrêt brutal, panne de machine), le bail expire et un autre worker
  la reprend. Au bout de 3 tentatives interrompues, la tâche est abandonnée et l'échec inscrit sur
  l'export ou l'import, là où l'utilisateur le voit.
- **Rejouable** : au moins une exécution, donc chaque traitement peut repartir. Un export recommence
  sous le même numéro (la photo est prise dans une seule transaction) ; un import repart du début avec un
  rapport remis à zéro (les lignes déjà écrites deviennent « inchangées ») ; un effacement reprend à
  son curseur. Une tâche déjà terminée n'est pas refaite.
- **Erreurs** : une erreur du traitement (langue inconnue, fichier illisible) est définitive, sans
  nouvelle tentative ; seules les interruptions sont rejouées.
- **Équité** : un client ne fait tourner qu'une tâche de chaque sorte à la fois ; deux demandes
  d'effacement en attente pour un client n'en font qu'une.
- **Arrêt propre** : sur `SIGTERM`, le worker cesse de prendre des tâches et termine celles en cours
  (30 s au plus ; au-delà, elles seront reprises à l'expiration du bail).
- **Balayage** : toutes les 10 s, le worker indexe l'outbox des clients (écritures faites hors de l'API)
  et relance les effacements en attente dont la demande se serait perdue. L'API, elle, indexe toujours
  ses propres écritures tout de suite.

Vérifié sur le client de 500 000 produits : un export complet lancé, son worker tué par `kill -9` au
bout de 15 s, un second worker le reprend à l'expiration du bail (15 s pour l'essai) et le termine ;
la tâche compte 2 tentatives, l'archive est complète (515 Mo, 500 000 produits).

## Import CSV/Excel

Produits, arborescence interne ou listes de valeurs, depuis un CSV (séparateur et encodage UTF-8/Windows-1252 détectés)
ou un XLSX (première feuille), lus en flux ([src/import/](src/import/)). Les colonnes suivent le format de
nos exports : `code`, `type`, `category` (code ou chemin), `color`, `name[fr_FR]`. Un export se réimporte
donc tel quel, sans rien changer.

1. **Dépôt** : le fichier est analysé et une correspondance colonne → cible est proposée ; les colonnes
   non reconnues sont ignorées et listées (`analysis.unknown`). Rien n'est encore écrit.
2. **Correction** (facultative) : correspondance et options (type par défaut, cellules vides ignorées ou
   effaçantes, virgule décimale, format de date, séparateur, encodage), vérifiées à l'enregistrement.
3. **Exécution**, éventuellement en « vérifier seulement » : tout est exécuté, règles de la base comprises,
   puis annulé.
4. **Rapport** : créés, modifiés, inchangés, en erreur ; erreurs ligne par ligne (ligne, colonne, code,
   message), 10 000 gardées au plus, téléchargeables en CSV.

```bash
node src/cli.ts import --file produits.csv [--type shoes] [--empty erase] [--dry-run]
node src/cli.ts import --kind categories --file arbre.csv
curl -X POST -H "Authorization: Bearer pim_…" -H "Content-Type: text/csv" \
     --data-binary @produits.csv "localhost:3000/v1/imports?kind=products&name=produits.csv"
```

- **Lignes en erreur** : les bonnes lignes sont importées, les autres rapportées. Toutes les erreurs
  d'une ligne sont relevées, pas seulement la première.
- **Produits, par lots de 500** : une transaction et quelques requêtes groupées par lot, quel que soit le
  nombre de valeurs. Si la base refuse le lot (feuille, plafond), il est rejoué ligne à ligne pour
  isoler les fautives.
- **Rien d'inutile** : un produit sans changement garde sa version et n'entre ni dans l'historique ni
  dans l'index. Une valeur traduite égale à celle de la langue de repli, sans valeur propre, n'est pas
  enregistrée : la langue continue d'hériter (c'est ce que contient un export).
- **Type définitif** : un fichier ne peut pas changer le type d'un produit existant.
- **Arborescence** : fichier lu en entier (50 000 lignes au plus) et trié, parents avant enfants. Les
  boucles et les parents inconnus sont signalés ; chaque ligne a son point de sauvegarde.
- **Médias** (`kind=media`), comme le modèle « asset » de l'ancien PIM : une ligne par média, colonnes `code`,
  `url` (le fichier, téléchargé), `file_name`, `name`, `type`, `folder`, `tags` (séparées par `|`), attributs
  (`credit`, `alt[fr_FR]`) et `link[<type>]`. Les noms de l'ancien PIM (`media_code`, `media_name`,
  `original_filename`, `media_classification_code`) sont reconnus. Un média absent est créé (URL
  obligatoire) ; un média existant est mis à jour, et son fichier remplacé seulement s'il diffère (empreinte),
  vignettes refaites par le worker. Les fichiers se téléchargent en parallèle (8 à la fois,
  `PIM_IMPORT_DOWNLOADS`) ; les lignes s'écrivent une à une dans l'ordre du fichier (une ligne peut lier un média
  créé plus haut), chacune dans sa transaction, et le rapport suit cet ordre. Le fichier est posé en dernier :
  une ligne refusée ne touche pas au fichier en place. Téléchargement en http(s) seulement, 2 Gio et 5
  minutes au plus ; les adresses du réseau interne sont refusées, redirections comprises
  ([src/download.ts](src/download.ts) ; `PIM_IMPORT_PRIVATE_URLS=1` les autorise pour des essais). « Vérifier »
  contrôle les lignes sans télécharger. Mesuré : 1 000 images depuis un serveur local en 3,4 s ; 200 fichiers
  servis avec 100 ms de latence chacun en 2,7 s (plus de 20 s une ligne à la fois). Réimporter un fichier venu
  d'ailleurs le retélécharge pour comparer son empreinte ; un fichier de ce PIM se relit sur place.
- **Listes de valeurs** (`kind=options`), comme le modèle « predefined_value » de l'ancien PIM : une ligne
  par valeur, colonnes `attribute`, `code`, `label[<langue>]`, `description[<langue>]` et `link[<type>]`
  (types de lien du type de valeur de la liste). Les noms de colonnes de l'ancien PIM (`attribute_code`,
  `value_code`, `value_label-fr_FR`, `value_description-fr_FR`) sont reconnus. Une valeur absente est créée
  en fin de liste, dans l'ordre du fichier ; une valeur existante est mise à jour, langue par langue ;
  rien n'est supprimé. 200 000 lignes au plus, sous le verrou du modèle, un point de sauvegarde par
  ligne. Mesuré sur `demo` : 20 000 valeurs créées en 19 s ; ses 17 900 valeurs réimportées (inchangées)
  en 0,7 s.
- **Export des listes** : `GET /v1/value-lists/export?format=csv|xlsx[&attributes=…][&locales=…]`
  (bouton « Exporter les listes » de l'écran Modèle) rend toutes les listes au format de leur import, donc
  réimportables sans changement ; 0,2 s pour les 17 900 valeurs de `demo`.
- **Mesuré** sur le client de 500 000 produits × 30 langues : 200 000 chaussures, 9 attributs dont 3
  traduits en 2 langues (98 Mo de CSV). Réimport à l'identique (tout inchangé) 12 s, prix modifié sur
  chaque ligne 23 s, création dans un client vide 17 s, soit 9 000 à 17 000 lignes par seconde. Seules
  les langues du fichier (et leurs langues de repli) sont relues ; l'indexation suit par l'outbox.
- **API** : `POST /v1/imports` (corps = le fichier), `PATCH /v1/imports/:id`, `POST /v1/imports/:id/run`
  (202), `GET /v1/imports` (récents), `GET /v1/imports/:id`, `GET /v1/imports/:id/errors` (CSV). Réservé à l'accès complet.

## Interface

Application React ([web/](web/)) : Vite, TypeScript, Mantine, TanStack Query. Elle n'utilise que l'API
publique, par un client typé généré depuis la description OpenAPI.

```bash
npm run api          # API sur le port 3000
npm run worker       # exports, imports et effacements (ou PIM_WORKER=inline npm run api)
npm run web          # interface sur http://localhost:5173 (relaie /v1 vers l'API)
                     # puis « Créer un espace », ou un compte sur un espace existant : node src/cli.ts admin --tenant demo --email …
npm run openapi      # après un changement de l'API : régénère web/openapi.json et web/src/api/schema.d.ts
npm --prefix web run e2e   # parcours de bout en bout dans Chromium (API et client « web » dédiés)
```

| Écran | Contenu |
|---|---|
| Connexion | Email et mot de passe ; inscription d'un nouvel espace ; mot de passe oublié ; acceptation d'une invitation |
| En-tête | Espace courant (et changement d'espace), compte, changement de mot de passe, déconnexion |
| Produits | Recherche par branche, type et conditions sur des attributs filtrables ; pages de 100 ; ouverture par code |
| Fiche produit | Valeurs dans une langue à la fois ; attributs renseignés d'abord, les 2 000 par recherche ou par pages ; nœud interne ; enregistrement avec contrôle de version |
| Arborescence | Arbre, fiche du nœud (libellé, parent, position, type, actif, attributs, liens), création, suppression, lien vers ses produits |
| Imports | Dépôt CSV/XLSX, correspondance colonne par colonne avec exemples, options, vérification puis import, compteurs et erreurs, rapport complet |
| Exports | Canal, format, langues et attributs ; suivi ; téléchargement de l'archive |
| Médias | Dépôt de fichiers, grille de vignettes, recherche, fiche du média (aperçu, nom, métadonnées, produits liés, suppression) |
| Utilisateurs | Membres (rôle, profil, retrait), invitations (lien à copier, annulation), profils d'accès (branches), jetons d'API (créés une fois, révoqués) |
| Modèle | Attributs (recherche, création, libellés par langue, filtrable, règles, valeurs de liste et leurs liens, type de valeur, suppression), types (libellé, attributs ajoutés, retirés, ordonnés et groupés ; arbre des groupes ; types de lien ; complétudes avec liens requis), langues (repli, ajout, suppression), effacements en cours |

Les libellés des attributs et des types remplacent leurs codes dans la fiche, les filtres et l'import.

Le menu suit le rôle : un éditeur ou un lecteur ne voit que les produits et l'arborescence, et la fiche
d'un lecteur est en lecture seule.

La fiche produit s'affiche par groupes et sous-groupes, avec ses taux de complétude dans la langue
choisie (et ce qui manque) ; les listes se remplissent par leurs libellés ; les liens se posent par type,
avec un choix dans la médiathèque (ou l'envoi de nouveaux fichiers) et un ordre modifiable. La recherche filtre aussi sur une
complétude et sur une valeur de liste.

Douze parcours Playwright couvrent ces écrans (connexion et déconnexion, recherche et modification d'une
fiche, conflit de version, arborescence, import complet, export, modèle, inscription, invitation d'un
lecteur, modèle enrichi, médias et liens, liens d'un nœud). Un test vérifie aussi que `web/openapi.json` correspond
à l'API : modifier l'API sans régénérer les types du front fait échouer `npm test`.

## Démarrer

Il faut Docker et Node 24 ou plus. Node exécute TypeScript directement, sans compilation.

```bash
npm install
npm run up                                          # PostgreSQL (54329) et Elasticsearch (59200)
npm test                                            # compile l'API puis lance tous les tests (un préfixe de base par fichier)
node src/cli.ts seed --products 10000 --locales 2   # supprime, recrée et remplit le client « demo »
node src/cli.ts index
node src/cli.ts export --out exports/web.zip
node src/bench.ts                                   # temps de réponse unitaires
node src/cli.ts create --tenant acme                # client vide : base pim_t_acme, index pim_acme_products
node src/cli.ts drop --tenant acme                  # supprime sa base, son index et son entrée d'annuaire
node src/cli.ts admin --tenant demo --email moi@exemple.fr   # un compte administrateur pour se connecter à l'interface
```

Toutes les commandes acceptent `--tenant <code>` (par défaut `demo`).

`docker compose down -v` arrête les services et supprime les données.

## Contenu de l'export

| Fichier | Contenu |
|---|---|
| `arborescence.csv` | Tous les nœuds, y compris vides : parent, chemin, position, libellés, nombre de produits |
| `affectations.csv` | Nœud, produit, position, origine. Affectations directes : un parent n'inclut pas ses enfants |
| `produits_<type>.jsonl` ou `.csv` | Chaque produit une seule fois, avec le chemin de son nœud interne (`category`), langue de repli appliquée |
| `valeurs.csv` | Valeurs des listes exportées (les fichiers produits n'en portent que les codes) : libellés et descriptions dans les langues de l'export, liens. Même format que l'import des listes |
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
  idempotentes, rejouées au démarrage de l'API. Avec les comptes et les sessions, il faudra bientôt des
  migrations comme celles des bases clients.
- Changer une langue de repli change les valeurs exportées sans changer la version des produits :
  l'export suivant doit être complet, et l'index doit être reconstruit (`index`).
- Utilisateurs : aucun email n'est réellement envoyé ; l'adresse email n'est pas vérifiée à
  l'inscription ; les limites de débit sont gardées en mémoire, par processus ; l'API a besoin du compte
  d'administration PostgreSQL pour créer l'espace d'une inscription (en production, un service de
  création à part). Pas encore de SSO ni de double authentification.
- Les attributs des nœuds n'ont pas d'historique, et les médias attachés aux nœuds (comme dans l'ancien
  PIM) attendent la gestion des médias.
- Worker : l'API et les workers doivent partager les dossiers `exports/` et `imports/` (même machine ou
  volume partagé) ; un stockage objet (S3) les remplacera. Un export ou un import interrompu repart du
  début, pas de là où il en était. La file n'a pas encore d'écran de suivi ni de purge des tâches
  terminées.
- L'import ne crée pas d'attributs : une colonne inconnue est ignorée. Il est réservé au rôle admin.
- Modèle enrichi : la fiche charge la liste
  de chaque attribut affiché (une requête par liste).
- Médias et liens : les médias n'ont pas de complétude ; les liens des nœuds et
  des valeurs de liste n'ont pas d'historique ; à l'import, un produit lié doit exister ou figurer dans le même
  lot de 500 lignes ; les fichiers sont sur disque, à partager entre l'API et les workers ; supprimer un
  type de lien met à jour ses fiches dans la même transaction (lent s'il y en a beaucoup).
- Interface : la liste de produits n'affiche que les codes (la recherche ne renvoie pas encore de
  libellé), et l'application n'est pas encore servie par l'API en production (seulement en
  développement, par le relais de Vite).
- Variantes : une variante ne reprend pas les valeurs de son produit, comme dans l’ancien PIM (choix confirmé ; seuls les droits suivent le produit) ; pas d'action groupée pour
  rattacher d'un coup des variantes existantes (l'import le fait) ; l'import ne fixe pas la position
  (une nouvelle variante va en dernier) ; l'onglet Variantes montre les 500 premières.
- La recherche plein texte et l'Excel à plat ne sont pas faits.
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
