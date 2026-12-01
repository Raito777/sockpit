#!/usr/bin/env bash
# Essai rapide de l'image : démarre, sert la page, protège l'API, accepte un mot de passe.
#   bash scripts/docker-smoke.sh [image]       (défaut : sockpit/sockpit)
set -euo pipefail
image="${1:-sockpit/sockpit}"
fail() { echo "ÉCHEC : $*" >&2; docker logs sockpit-smoke >&2 || true; exit 1; }
cleanup() { docker rm -f sockpit-smoke >/dev/null 2>&1 || true; }
trap cleanup EXIT

wait_ready() {
  for _ in $(seq 1 50); do
    curl -fsS -o /dev/null http://127.0.0.1:4799/ 2>/dev/null && return 0
    sleep 0.2
  done
  fail "le collecteur ne répond pas"
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

echo "1. sans mot de passe"
cleanup
docker run -d --name sockpit-smoke -p 127.0.0.1:4799:4700 "$image" >/dev/null
wait_ready
curl -fsS http://127.0.0.1:4799/ | grep -q '<div id="app">' || fail "page non servie"
[ "$(code http://localhost:4799/api/sessions)" = 200 ] || fail "API refusée en local"
[ "$(code -H 'Host: 192.168.1.10:4799' http://127.0.0.1:4799/api/sessions)" = 403 ] || fail "API ouverte à un autre nom d'hôte sans mot de passe"
[ "$(code -X POST -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:4799/ingest)" = 400 ] || fail "/ingest ne valide pas les lots"
docker logs sockpit-smoke 2>&1 | grep -q "MCP coupé" || fail "MCP actif sans jeton alors que l'image écoute sur 0.0.0.0"
docker exec sockpit-smoke id -un | grep -qx node || fail "le conteneur ne tourne pas sous l'utilisateur node"
cleanup

echo "2. avec mot de passe"
docker run -d --name sockpit-smoke -p 127.0.0.1:4799:4700 -e SOCKPIT_PASSWORD=essai-docker "$image" >/dev/null
wait_ready
[ "$(code -H 'Host: sockpit.example.com' http://127.0.0.1:4799/api/sessions)" = 401 ] || fail "API ouverte sans connexion"
jar=$(mktemp)
[ "$(code -c "$jar" -H 'Host: sockpit.example.com' -H 'Content-Type: application/json' -d '{"password":"essai-docker"}' http://127.0.0.1:4799/api/login)" = 200 ] || fail "connexion refusée"
[ "$(code -b "$jar" -H 'Host: sockpit.example.com' http://127.0.0.1:4799/api/sessions)" = 200 ] || fail "API refusée après connexion"
rm -f "$jar"
echo "image $image : OK"
