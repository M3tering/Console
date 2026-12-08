#!/usr/bin/env bash
# Show the agent's journal on a managed gateway: how full it is, by state and meter, what is still in
# progress, and what is waiting for central. Read-only. Run in the gateway's Console folder.
#   ./journal-status.sh            summary, listing up to 20 reports still in progress
#   ./journal-status.sh --show 100 list up to 100 of them
set -euo pipefail
show=20
while [[ $# -gt 0 ]]; do
  case "$1" in
    --show) [[ $# -ge 2 && "$2" =~ ^[0-9]+$ ]] || { echo 'Use --show followed by a whole number.' >&2; exit 2; }; show=$2; shift 2 ;;
    -h|--help) sed -n '2,5p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1 (use --show N)" >&2; exit 2 ;;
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
# The limit the running agent actually uses (its .env value, or its built-in default).
limit=$("${args[@]}" exec -T agent printenv AGENT_QUEUE_LIMIT 2>/dev/null | tr -cd '0-9' || true)
exec "${args[@]}" exec -T -e JOURNAL_SHOW="$show" -e JOURNAL_LIMIT="$limit" console node - < scripts/journal-status.cjs
