# Opt-in test deployment

For everyday installation and updates, follow [../deployment-guide.md](../deployment-guide.md).
This page keeps the detailed security notes and advanced options.

This branch is for isolated evaluation, not a production rollout. Read
[test-plan.md](test-plan.md) for executed checks and release gates. No live gateway,
meter, ChirpStack server or blockchain was contacted during implementation.
Published tag names below describe the workflow convention; do not assume an image
exists until that branch's workflow and provenance have been checked.

## Existing standalone installations

Keep `.env`, `compose.yaml`, project name, volumes and `auto-compose.sh` unchanged.
With no role configured the Console stays standalone, without a Console login.
Manager is removed, including telemetry/commands UI; old Manager environment
variables are ignored with one warning. Its SQLite tables are preserved. Use
ChirpStack's device queue for technician downlinks and your external monitoring
tool for telemetry.

Manual update and rollback still use the existing script:

```sh
./auto-compose.sh --image ghcr.io/fluxion9/console:main
./auto-compose.sh --image ghcr.io/fluxion9/console@sha256:PREVIOUS_RECORDED_DIGEST
```

Replace the placeholder with a previously recorded trusted digest. This document
is not authorization to run either command on production.

## Central test server

Start from `.env.example` only on a new checkout; never overwrite an existing
`.env`. Configure the existing contract/module settings for an isolated test
network, plus `CENTRAL_DOMAIN`, `CENTRAL_ADMIN_USERNAME` and a unique
`CENTRAL_ADMIN_PASSWORD` of at least 7 characters. Set file permissions to 0600.
The bootstrap user is created once; changing its environment password does not
silently reset an existing account. Central does not connect directly to MQTT,
SSH or ChirpStack. Existing module hooks and contract configuration are still
needed for billing; never point a test deployment at a production wallet.

```sh
docker compose -f compose.central.yaml pull
docker compose -f compose.central.yaml up -d
```

The file opts into central role, binds Console to loopback, and runs Caddy on the
host network for TLS. DNS must point to this test server and ports 80/443 must be
available. Only the explicit loopback reverse-proxy peers are trusted. Do not
publish the unencrypted backend port or set broad trusted-proxy ranges.
Caddy follows its [reverse proxy documentation](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy).
All desktop pages, APIs and browser upgrades require a central session. Agent
enrollment is a narrowly scoped one-time-token endpoint. Logout/expiry also close
active user sockets. Local roles retain LAN access without a Console login.

## Gateway enrollment and owner files

Keep the existing gateway `.env` with MQTT/ChirpStack and fallback contract
configuration. Add `CENTRAL_URL=wss://YOUR_TEST_CENTRAL_HOST`. Default
`MQTT_URL` behavior remains `CHIRPSTACK_HOST:1883`; do not add a second broker.
Stop the old standalone Console before starting the managed pair under the same
Compose project. Do not run both subscribers concurrently.

For the default root runtime, create shared owner-only files once:

```sh
sudo install -d -m 700 .data/agent .data/updater
sudo node - <<'JS'
const fs=require('fs'),crypto=require('crypto');
for(const name of ['fallback-secret','updater-secret']) {
  try { fs.writeFileSync(`.data/agent/${name}`,crypto.randomBytes(32).toString('base64url'),{flag:'wx',mode:0o600}); }
  catch(error) { if(error.code!=='EEXIST') throw error; }
}
JS
```

This procedure is idempotent and never prints or replaces a secret. Use the
actual runtime UID if running without root; permissive files or a mismatched
owner are intentionally refused. The agent credential and operation journal live
in this directory, never the image.

Log into central, open Manage gateways, create the test gateway, and copy its
one-time enrollment token into `AGENT_ENROLLMENT_TOKEN` in the gateway's protected
`.env`. Tokens expire after 30 minutes and are single use. Then:

```sh
docker compose -f compose.gateway.yaml pull
docker compose -f compose.gateway.yaml up -d
```

After enrollment, remove the token from `.env`; the long-lived credential is
stored atomically in the owner-only credential file. A lost enrollment response
requires revocation and a new token, not token reuse. Rotate credentials from
central while connected; old/new overlap for two minutes until the agent persists
and acknowledges the new credential. Revocation immediately disconnects it.

Local fallback RPC listens on 127.0.0.1:3011 (`GATEWAY_FALLBACK_PORT`) and requires the shared secret.
Never proxy that port. Gateway Console serves the existing LAN UI; the agent owns
MQTT, uses a stable persistent QoS-1 session, and forwards only signed FPort 2
reports. No autonomous MQTT takeover occurs when the agent dies: restart it and
retain the journal. This avoids two relay deciders. The journal has a hard
`AGENT_QUEUE_LIMIT`; full storage stops ingestion without deleting idempotency
records. Monitor pending/uncertain/reconciled counts and provision storage before
the bound is reached. See design.md for the deliberately conservative availability
tradeoff and reconciliation rules.

## Tunnel policy

Gateway owners control each purpose separately. SSH defaults to 127.0.0.1:22;
ChirpStack uses the existing configured web endpoint. No other tunnel purpose exists.
Central cannot override these settings. SSH uses first-use host-key pinning and
refuses changes; investigate legitimate key changes before manually removing that
gateway's `central_hostkeys` record. Do not routinely disable host-key validation.

## Optional signed updater

Only `compose.updater.yaml` mounts Docker. The agent never receives Docker access.
Remote updates are on by default: `./auto-compose.sh` starts the updater on every
gateway whose checkout has a GitHub `origin` remote. To turn them off, add this to
the gateway's protected `.env` and run `./auto-compose.sh`:

```dotenv
REMOTE_UPDATES_ENABLED=false
# Optional: UPDATER_ALLOWED_REFS (default refs/heads/main), UPDATER_RECONNECT_TIMEOUT_MS
```

The script starts the updater and keeps it current on every run. It sets the
Compose project and the absolute checkout path itself, and mounts that same path
into the updater so Compose bind mounts resolve on the Docker host. If the
registry/API requires authentication, set `UPDATER_GITHUB_TOKEN` to a narrowly
scoped read token; only the updater receives it.

The trusted repository is **not** configured in `.env`. It is taken from the
checkout's GitHub `origin` remote. For a checkout of `<owner>/<repo>` the trust
identity is GitHub's OIDC issuer, source repository `<owner>/<repo>`, workflow
`<owner>/<repo>/.github/workflows/ci.yml`, and the allowed source refs. Accepted
images are `ghcr.io/<owner>/<repo>@sha256:…`, and the updater image is
`ghcr.io/<owner>/<repo>-updater:main`. Remote updates are refused if the checkout
has no GitHub remote. The updater itself has no built-in repository and won't
start without one.
`gh attestation verify` checks signed provenance and subject digest before the
updater pulls/restarts anything. The workflow attests each published platform and
manifest, never pull-request builds. An unsigned/wrongly signed digest is refused.
The updater itself is owner-installed and is not replaced remotely.

In central's gateway list, **Update**, **Update selected** and **Update all** send
the digest that `ghcr.io/<owner>/<repo>:main` points at (central asks GHCR; set
`CENTRAL_RELEASE_TAG` on central to follow another tag). Under a card, **Update
history and a specific build** takes any other signed digest. Jobs for offline
gateways wait on central and are delivered when they reconnect. Queued work can
be cancelled before execution while the gateway is online.
The updater replaces Console and agent together, keeping project, `.env`, data,
credentials and volumes. It records the previous image ID before replacement.
Failed readiness, or no authenticated agent reconnect within the configured window,
rolls back, unless the new agent reported that central is unreachable for network
reasons (DNS, no route, timeout) and the pair is still healthy at the deadline: then
the update stands and its result reaches central when the link returns. Signature
checks and downloads are retried for about 8 minutes; a check or download
interrupted by a restart starts again (up to 3 times). Those failures change nothing
and don't block the digest. Interrupted replacement rolls back on updater restart,
and digests that failed after replacement are blocked from automatic retry. No general shell command/script is accepted.

Set `REMOTE_UPDATES_ENABLED=false` locally and rerun `./auto-compose.sh` (or restart only the updater) to disable
remote updates; central cannot turn them back on. Rollout starts when an administrator
presses an update button; the signed updater has no scheduler of its own. To follow
`main` with no clicks, use the update timer in the
[deployment guide](../deployment-guide.md#automatic-updates); it leaves digest-pinned Consoles alone. A remote update does not rewrite
`.env` image preferences: record/pin a successful image there before a later manual
Compose recreation. Review each target digest before retrying a failed release.

## systemd alternative and return to standalone

Use the same built image/artifacts and owner-controlled paths. A systemd unit for
the agent can use `ExecStart=/usr/bin/node /opt/console/dist/agent/index.js`,
`WorkingDirectory=/opt/console`, `EnvironmentFile=/etc/console/gateway.env`,
`Restart=always`, `UMask=0077`, `NoNewPrivileges=true`, `ProtectSystem=strict`,
`ReadWritePaths=/var/lib/console-agent`, and the owner runtime user. Set absolute
credential/fallback paths accordingly. Install Console as a separate unit; never
start its standalone MQTT subscriber alongside the agent. The Docker updater is
specific to the Compose topology and must stay disabled for systemd deployments.
No system packages or service files are installed automatically by this feature.

To return to standalone, stop agent/updater first, reconcile or explicitly resolve
pending owned operations, remove the opt-in role settings, and use the original
`compose.yaml`/`auto-compose.sh` with a recorded image. Preserve all journals and
SQLite files. Never delete uncertain ownership records to force a relay reply.

## Device inventory API

Authenticated operators can inspect `/api/devices/gateways`. Offers learn the last
observed gateway for each DevEUI. `POST /api/devices/{devEui}/gateway` with JSON
`{"gateway":"GATEWAY_ID"}` pins an observed device's preferred assignment; use
`{"gateway":null}` to resume discovery. Requests must come from the same-origin
logged-in session. An assignment never transfers ownership of an already
committed uplink or permits another relay reply for its event ID.
