#!/usr/bin/env bash
# Mesure complète sur le client « demo », qui est supprimé puis recréé. Usage : scripts/mesures.sh <produits> <langues>
set -euo pipefail
cd "$(dirname "$0")/.."
products=${1:-500000}
locales=${2:-30}

free_gb() { df -Pk . | awk 'NR==2 {print int($4 / 1048576)}'; }
guard() { [ "$(free_gb)" -ge 4 ] || { echo "Arrêt : moins de 4 Go libres sur le disque"; exit 1; }; }
step() { echo; echo "== $1"; }

step "génération : $products produits, $locales langues"; guard
node src/cli.ts seed --products "$products" --locales "$locales"; guard
step "indexation"
node src/cli.ts index; guard
step "export JSONL, 2 langues, tous les attributs"
node src/cli.ts export --out exports/web-jsonl.zip --lang fr_FR,en_US; guard
step "temps de réponse"
node src/bench.ts
step "export CSV, 2 langues, 5 attributs, avec différentiel"
node src/cli.ts export --format csv --out exports/web-csv.zip --lang fr_FR,en_US --attributes name,color,brand,price,status
step "tailles"
docker compose exec -T postgres psql -U pim_admin pim_t_demo -Atc "SELECT relname, reltuples::bigint, pg_size_pretty(pg_total_relation_size(oid))
  FROM pg_class WHERE relnamespace = 'pim'::regnamespace AND relkind = 'r' ORDER BY pg_total_relation_size(oid) DESC LIMIT 5"
curl -fsS "http://127.0.0.1:59200/_cat/indices/pim_demo_products?h=docs.count,store.size"
ls -l exports
echo "disque libre : $(free_gb) Go"
