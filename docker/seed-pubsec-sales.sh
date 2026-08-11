#!/usr/bin/env bash
# Seed the US PubSec sales team fixture (personas + hybrid sorties).
# Usage (repo root): ./docker/seed-pubsec-sales.sh [base-url]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BASE="${1:-http://127.0.0.1:4173}"
exec node "$ROOT/scripts/pubsec-sales-fixture.js" "$BASE"
