#!/usr/bin/env bash
# Keep this Console current without manual steps. Each run fast-forwards this checkout, re-pulls the
# image tag the Console runs, and runs ./auto-compose.sh only when either brought something new.
# auto-compose.sh checks readiness and restores the previous image on failure, as it does by hand.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
unit=console-auto-update
systemd_dir=${AUTO_UPDATE_SYSTEMD_DIR:-/etc/systemd/system}
state_dir=.data/auto-update
log() { echo "[auto-update] $*"; }
die() { echo "[auto-update] $*" >&2; exit "${2:-1}"; }

usage() {
  cat <<'EOF'
Usage: sudo ./auto-update.sh --install [--interval 15min]
       sudo ./auto-update.sh --uninstall
       ./auto-update.sh --status
       sudo ./auto-update.sh            (check and update once, now)
Installs a systemd timer that checks this checkout's branch and the Console image it runs, and
redeploys with ./auto-compose.sh when either changed. A Console pinned to an image digest is not
moved. A build that failed to deploy is not retried until a newer one is published.
EOF
}

install_timer() {
  local interval=$1 dir=$PWD
  [[ "$interval" =~ ^[0-9]+(s|min|h)$ ]] || die 'The interval must look like 90s, 15min or 1h.' 2
  [[ "$(id -u)" -eq 0 ]] || die 'Run the install with sudo: it adds a systemd timer.'
  command -v systemctl >/dev/null || die 'systemd is required for automatic updates.'
  # systemd unit files treat %, spaces and quotes specially; keep the path plain.
  [[ "$dir" =~ ^[A-Za-z0-9._/@+-]+$ ]] || die "Move the checkout to a path without spaces or special characters: $dir" 2
  [[ -f .env ]] || die 'Deploy with ./auto-compose.sh first; automatic updates keep an existing deployment current.'
  local service="$systemd_dir/$unit.service"
  if [[ -f "$service" ]] && ! grep -qF "$dir/auto-update.sh" "$service"; then
    die "$unit is already installed for another checkout ($(sed -n 's/^ExecStart=.* //p' "$service")). Uninstall it there first."
  fi
  cat > "$service" <<EOF
[Unit]
Description=Update M3tering Console in $dir
Wants=network-online.target
After=network-online.target docker.service

[Service]
Type=oneshot
ExecStart=/bin/bash $dir/auto-update.sh
TimeoutStartSec=45min
Nice=10
EOF
  # A random delay spreads many gateways' downloads instead of all pulling the moment CI publishes.
  cat > "$systemd_dir/$unit.timer" <<EOF
[Unit]
Description=Check for M3tering Console updates every $interval

[Timer]
OnActiveSec=2min
OnUnitActiveSec=$interval
RandomizedDelaySec=5min

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --now "$unit.timer"
  log "Installed: checks every $interval (first check within a few minutes)."
  log "Follow it with: journalctl -u $unit -f"
}

uninstall_timer() {
  [[ "$(id -u)" -eq 0 ]] || die 'Run the uninstall with sudo.'
  systemctl disable --now "$unit.timer" 2>/dev/null || true
  rm -f "$systemd_dir/$unit.service" "$systemd_dir/$unit.timer"
  systemctl daemon-reload
  log 'Automatic updates are off. Update by hand with: git pull && ./auto-compose.sh'
}

case "${1:-}" in
  --install)
    interval=15min
    if [[ "${2:-}" == --interval ]]; then [[ -n "${3:-}" ]] || die 'Missing value for --interval' 2; interval=$3
    elif [[ -n "${2:-}" ]]; then die "Unknown option: $2" 2; fi
    install_timer "$interval"; exit 0 ;;
  --uninstall) uninstall_timer; exit 0 ;;
  --status)
    systemctl list-timers --all "$unit.timer" 2>/dev/null || true
    journalctl -u "$unit" -n 30 --no-pager 2>/dev/null || true
    exit 0 ;;
  --help|-h) usage; exit 0 ;;
  '') ;;
  *) usage >&2; exit 2 ;;
esac

mkdir -p "$state_dir"
exec 9>"$state_dir/lock"
flock -n 9 || { log 'Another update is already running.'; exit 0; }

# Git refuses to work in a repository owned by another user, and files it writes as root would lock
# the owner out; so run git as the checkout's owner.
owner=$(stat -c %U .)
as_owner=()
if [[ "$(id -u)" -eq 0 && "$owner" != root ]]; then as_owner=(runuser -u "$owner" --); fi
g() { ${as_owner[@]+"${as_owner[@]}"} git "$@"; }

# Only containers created from this folder count; other Compose projects on the host are left alone.
container=''
while IFS= read -r candidate; do
  [[ -n "$candidate" ]] || continue
  if [[ "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$candidate")" == "$PWD" ]]; then
    container=$candidate; break
  fi
done < <(docker ps -q --filter label=com.docker.compose.service=console)
[[ -n "$container" ]] || die 'No running Console from this folder. Deploy it with ./auto-compose.sh first.'
project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$container")
ref=$(docker inspect --format '{{.Config.Image}}' "$container")
running=$(docker inspect --format '{{.Image}}' "$container")

# 1. Code: fast-forward only. Local commits or conflicting edits are never overwritten.
branch=$(g symbolic-ref --short -q HEAD || true)
if [[ -z "$branch" ]]; then
  log 'The checkout is not on a branch; code is not updated.'
elif ! g fetch --quiet origin "$branch"; then
  log "Could not fetch origin/$branch; trying again next time."
elif [[ "$(g rev-parse HEAD)" != "$(g rev-parse FETCH_HEAD)" ]]; then
  old=$(g rev-parse --short HEAD)
  if g merge --ff-only --quiet FETCH_HEAD; then log "Code updated: $old -> $(g rev-parse --short HEAD)."
  else log "origin/$branch cannot be fast-forwarded here (local commits or edits); code is not updated."; fi
fi
# The newest commit that changed how the Console is deployed. Other commits only reach a running
# Console through a new image, so they alone never restart it.
deploy_commit=$(g log -1 --format=%h -- auto-compose.sh 'compose*.yaml' deploy)

# 2. Image: re-pull the tag already running. Unchanged, this transfers only a few KB.
target=$running
if [[ "$ref" == *@sha256:* ]]; then
  log "The Console is pinned to $ref; its image is not changed. Run ./auto-compose.sh --image <tag> to follow a tag again."
elif docker pull --quiet "$ref" >/dev/null; then
  target=$(docker image inspect --format '{{.Id}}' "$ref")
else
  log "Could not check $ref for a new build; trying again next time."
fi

# 3. Deploy only what has not been deployed yet, and never retry a combination that failed.
key="$target $deploy_commit"
deployed=$(cat "$state_dir/deployed" 2>/dev/null || true)
failed=$(cat "$state_dir/failed" 2>/dev/null || true)
# Running the newest image with deployment files already applied (first check, or a deploy by hand).
if [[ "$target" == "$running" && ( -z "$deployed" || "${deployed#* }" == "$deploy_commit" ) ]]; then
  [[ "$key" == "$deployed" ]] || echo "$key" > "$state_dir/deployed"
  log 'Up to date.'; exit 0
fi
if [[ "$key" == "$deployed" ]]; then log 'Up to date.'; exit 0; fi
if [[ "$key" == "$failed" ]]; then
  log 'This version failed to deploy before; waiting for a newer build or commit.'; exit 0
fi
[[ "$target" == "$running" ]] || log "New image for $ref: ${target:7:12}."
log 'Deploying with ./auto-compose.sh...'
if bash ./auto-compose.sh --project-name "$project"; then
  echo "$key" > "$state_dir/deployed"; rm -f "$state_dir/failed"
  log 'Update finished.'
else
  echo "$key" > "$state_dir/failed"
  die 'Update failed; auto-compose.sh kept or restored the previous version. It is not retried until something new is published.'
fi
