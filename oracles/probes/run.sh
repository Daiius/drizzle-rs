#!/usr/bin/env bash
# Runs each request of a probe file through the harness and prints, per
# request, what it changes and the result of the change.
#   probes/run.sh probes/rename-drop.jsonl
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
bin=${DRIZZLE_ORACLE_HARNESS:-$here/harness/target/debug/drizzle-oracle-harness}
while IFS= read -r line; do
  printf '%s\n' "$line" | "$bin" | python3 -c '
import json, sys
req = json.loads(sys.argv[1]); a = json.load(sys.stdin)
prev = {t["name"]: [c["name"] for c in t["columns"]] for t in req["prev"]["tables"]}
cur = {t["name"]: [c["name"] for c in t["columns"]] for t in req["cur"]["tables"]}
renames = req.get("renames", {}).get("tables", [])
print("%s: %s -> %s, renames %s, rows %s: %s" % (req["op"], prev, cur, renames, req["rows"], a.get("result")))
' "$line"
done < "$1"
