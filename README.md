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

## Démarrer

Il faut Docker et Node 24 ou plus. Node exécute TypeScript directement, sans compilation.

```bash
npm install
npm run up                                          # PostgreSQL (54329) et Elasticsearch (59200)
npm test                                            # base et index séparés
node src/cli.ts seed --products 10000 --locales 2   # efface puis remplit la base du prototype
node src/cli.ts index
node src/cli.ts export --out exports/web.zip
node src/bench.ts                                   # temps de réponse unitaires
```

`docker compose down -v` arrête les services et supprime les données.

## Contenu de l'export

| Fichier | Contenu |
|---|---|
| `arborescence.csv` | Tous les nœuds, y compris vides : parent, chemin, position, libellés, nombre de produits |
| `affectations.csv` | Nœud, produit, position, origine. Affectations directes : un parent n'inclut pas ses enfants |
| `produits_<type>.jsonl` ou `.csv` | Chaque produit une seule fois, langue de repli appliquée |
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
- **Row-Level Security** sur toutes les tables d'un client. L'application utilise `pim_app`, qui ne
  possède aucune table ; sans client choisi, elle ne voit rien.

## Limites connues

- Un produit modifié pendant la photo peut être mal affecté. Le rapport compte ceux qui ont été
  trouvés par un filtre (`changedDuringExport`), pas ceux qui viennent d'en sortir.
- Un export interrompu repart de zéro.
- Rendre un attribut filtrable ou changer une langue de repli demande une réindexation complète.
- Seules les classifications de canal existent ; l'arborescence interne du PIM reste à modéliser.
- La recherche plein texte, l'Excel à plat, l'API HTTP et l'interface ne sont pas faits.
- Les données sont synthétiques : 100 attributs remplis par produit, dont 20 traduits.

## Mesures

Relevées le 30 décembre 2026 sur un Mac 8 Go dont la mémoire était saturée : à lire comme des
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

**Le maximum réel, 500 000 produits × 30 langues (15,5 millions de lignes), n'a pas été mesuré.** Prévoir
environ 16 Go pour les valeurs, 40 Go libres au total, et une machine de 32 Go de RAM ou plus :

```bash
scripts/mesures.sh 500000 30    # efface la base du prototype
```
