#!/usr/bin/env bash
# List readings waiting for the prover: per meter, its nonce confirmed on-chain and the stored readings
# above it (what ./prover-batch.sh sends). Read-only; nothing is sent or deleted.
#   ./prover-pending.sh            counts, plus the first 10 pending readings per meter
#   ./prover-pending.sh --show 50  list the first 50 per meter
#   ./prover-pending.sh --show all list every pending reading; --show 0 for counts only
set -euo pipefail
show=10
while [[ $# -gt 0 ]]; do
  case "$1" in
    --show) [[ $# -ge 2 && ( "$2" =~ ^[0-9]+$ || "$2" == all ) ]] || { echo 'Use --show followed by a whole number or "all".' >&2; exit 2; }
      if [[ "$2" == all ]]; then show=1000000000; else show=$2; fi; shift 2 ;;
    -h|--help) sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1 (use --show N or --show all)" >&2; exit 2 ;;
  esac
done
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
[[ -f .env ]] || { echo 'No .env here: run this in the Console folder of a deployed Console.' >&2; exit 2; }
env_value() {
  sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" .env | tail -1 \
    | sed -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}
# Use the role's compose file: the one ./auto-compose.sh recorded, or the one CONSOLE_ROLE implies.
compose_file=$(env_value COMPOSE_FILE)
if [[ -z "$compose_file" ]]; then
  case "$(env_value CONSOLE_ROLE)" in
    central) compose_file=compose.central.yaml ;;
    gateway) compose_file=compose.gateway.yaml ;;
    *) compose_file=compose.yaml ;;
  esac
fi
project=$(env_value COMPOSE_PROJECT_NAME)
# COMPOSE_FILE may list several files separated by ":" (e.g. central behind an external TLS proxy).
args=(docker compose)
IFS=: read -ra compose_files <<< "$compose_file"
for file in "${compose_files[@]}"; do args+=(-f "$file"); done
[[ -z "$project" ]] || args+=(--project-name "$project")
[[ -n "$("${args[@]}" ps -q console 2>/dev/null)" ]] || { echo "The Console isn't running here ($compose_file). Start it with ./auto-compose.sh." >&2; exit 1; }
exec "${args[@]}" exec -T -e PROVER_PENDING_SHOW="$show" console node - < scripts/prover-pending.cjs
