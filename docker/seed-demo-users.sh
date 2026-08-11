#!/usr/bin/env bash
# Seed local demo members after bootstrap (admin/admin).
# Usage (repo root): ./docker/seed-demo-users.sh [base-url]
set -euo pipefail
BASE="${1:-http://127.0.0.1:4173}"

login="$(curl -fsS -X POST "$BASE/api/v1/auth/login" \
  -H 'content-type: application/json' \
  -d '{"username":"admin","password":"admin"}')"
token="$(printf '%s' "$login" | python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])')"

for u in user1 user2 user3; do
  code="$(curl -sS -o /tmp/sortie-seed-user.json -w '%{http_code}' -X POST "$BASE/api/v1/users" \
    -H "authorization: Bearer $token" \
    -H 'content-type: application/json' \
    -d "{\"username\":\"$u\",\"password\":\"password\",\"displayName\":\"$u\",\"role\":\"member\"}")"
  if [ "$code" = "201" ]; then
    echo "created $u"
  elif [ "$code" = "409" ]; then
    echo "exists  $u"
  else
    echo "failed  $u HTTP $code $(cat /tmp/sortie-seed-user.json)" >&2
    exit 1
  fi
done

# Put all three on fed-team as editors when that sortie exists (ignore 404).
for u in user1 user2 user3; do
  curl -sS -o /dev/null -X POST "$BASE/api/v1/projects/fed-team/members" \
    -H "authorization: Bearer $token" \
    -H 'content-type: application/json' \
    -d "{\"username\":\"$u\",\"role\":\"editor\"}" || true
done
echo "demo users ready (admin/admin, userN/password)"
