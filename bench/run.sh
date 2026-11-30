#!/usr/bin/env bash
# Banc d'essai complet sous Linux (VM de Claude ou poste Linux), sans tsx :
# compile dans out/, lance collecteur + serveur profilé + bots, puis lit le profil CPU.
#   bash bench/run.sh [durée en s] [options du serveur…]
#   BOTS=1000 ROOMS=100 bash bench/run.sh 40 --no-collector
#   ADMIN=0 TRIGGER_AT=35 bash bench/run.sh 45   veille, déclenchement à 35 s
#   RECENT=0 …                                   sans tampon des dernières secondes
set -u
cd "$(dirname "$0")/.."
DUR=${1:-40}; shift || true
node node_modules/typescript/bin/tsc -p tsconfig.out.json || exit 1
rm -rf prof && mkdir -p prof
node out/bench/collector.js > prof/collector.log 2>&1 & C=$!
sleep 0.5
node --cpu-prof --cpu-prof-dir=prof out/bench/server.js "$@" > prof/server.log 2>&1 & S=$!
sleep 1
node out/bench/bots.js > prof/bots.log 2>&1 & B=$!
if [ -n "${TRIGGER_AT:-}" ]; then
  sleep "$TRIGGER_AT"
  node -e 'fetch("http://127.0.0.1:4700/trigger?reason=banc",{method:"POST"})'
  sleep $((DUR - TRIGGER_AT))
else
  sleep "$DUR"
fi
kill -INT $S; sleep 2; kill -INT $B $C 2>/dev/null; sleep 1
echo "--- serveur (dernières mesures)"; grep "\[serveur" prof/server.log | tail -3
echo "--- collecteur"; grep "\[collecteur\] joueurs" prof/collector.log | tail -2
echo "--- bots"; tail -1 prof/bots.log
echo "--- profil"; node out/bench/profile.js prof
