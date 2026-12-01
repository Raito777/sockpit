#!/usr/bin/env bash
# Quick check of the image: starts, serves the page, protects the API, accepts a password.
#   bash scripts/docker-smoke.sh [image]       (default: sockpit/sockpit)
set -euo pipefail
image="${1:-sockpit/sockpit}"
fail() { echo "FAILED: $*" >&2; docker logs sockpit-smoke >&2 || true; exit 1; }
cleanup() { docker rm -f sockpit-smoke >/dev/null 2>&1 || true; }
trap cleanup EXIT

wait_ready() {
  for _ in $(seq 1 50); do
    curl -fsS -o /dev/null http://127.0.0.1:4799/ 2>/dev/null && return 0
    sleep 0.2
  done
  fail "the collector does not answer"
}
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

echo "1. without a password"
cleanup
docker run -d --name sockpit-smoke -p 127.0.0.1:4799:4700 "$image" >/dev/null
wait_ready
curl -fsS http://127.0.0.1:4799/ | grep -q '<div id="app">' || fail "page not served"
[ "$(code http://localhost:4799/api/sessions)" = 200 ] || fail "API refused locally"
[ "$(code -H 'Host: 192.168.1.10:4799' http://127.0.0.1:4799/api/sessions)" = 403 ] || fail "API open to another host name without a password"
[ "$(code -X POST -H 'Content-Type: application/json' -d '{}' http://127.0.0.1:4799/ingest)" = 400 ] || fail "/ingest does not validate batches"
docker logs sockpit-smoke 2>&1 | grep -q "MCP server off" || fail "MCP on without a token although the image listens on 0.0.0.0"
docker exec sockpit-smoke id -un | grep -qx node || fail "the container does not run as the node user"
cleanup

echo "2. with a password"
docker run -d --name sockpit-smoke -p 127.0.0.1:4799:4700 -e SOCKPIT_PASSWORD=docker-test "$image" >/dev/null
wait_ready
[ "$(code -H 'Host: sockpit.example.com' http://127.0.0.1:4799/api/sessions)" = 401 ] || fail "API open without logging in"
jar=$(mktemp)
[ "$(code -c "$jar" -H 'Host: sockpit.example.com' -H 'Content-Type: application/json' -d '{"password":"docker-test"}' http://127.0.0.1:4799/api/login)" = 200 ] || fail "login refused"
[ "$(code -b "$jar" -H 'Host: sockpit.example.com' http://127.0.0.1:4799/api/sessions)" = 200 ] || fail "API refused after logging in"
rm -f "$jar"
echo "image $image : OK"
