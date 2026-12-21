# MOTAWERI Self-Hosted Deployment Guide (Phase 3)

MOTAWERI runs as an independent, self-hosted Node.js/Express + React/Vite orchestration server paired with a separate Docker build worker. **Zero mandatory dependency** on Google Cloud, Firebase, Cloud Run, or paid services.

## 1. Host Requirements
- **Minimum for Website builds:** Linux x86_64/arm64, 2 vCPU, 4 GB RAM, 20 GB free SSD, Docker Engine + Compose v2.
- **Recommended for Android APK/AAB builds:** Linux x86_64, 4+ vCPU, 8–16 GB RAM, 50+ GB free SSD, Docker Engine + Compose v2.
- **Optional host-side signature re-verification:** `apksigner` / `jarsigner` (from Android Build-Tools / JDK) on the server host.

Run the preflight check before deploying:
```bash
chmod +x scripts/self-hosted.sh
./scripts/self-hosted.sh preflight
```

## 2. Configure Environment (`.env`)
Copy `.env.example` to `.env` and fill in your own values (never commit `.env`):
- `OWNER_ACCESS_CODE`: Protects Owner sign-in (`POST /api/auth/login`).
- `SESSION_SECRET`: **REQUIRED in production** (`>=32` distinct random chars, e.g. `openssl rand -hex 32`). Server refuses to start if missing/weak/placeholder.
- `SOURCE_TOKEN_SECRET`: **REQUIRED in production** (`>=32` distinct random chars, **must differ** from `SESSION_SECRET`).
- `GEMINI_API_KEY` (or `LOCAL_AI_BASE_URL` + `LOCAL_AI_MODEL` for Ollama/llama.cpp/vLLM).
- `MOTAWERI_DOCKER_DEPS_NETWORK=motaweri-deps` (dedicated Stage 1 network with ICC disabled; Stage 2 build is always forced to `--network none`).
- `MOTAWERI_DEPS_ALLOWED_HOSTS`: Comma-separated package registry hostnames only (defaults to npm/Maven/Google/Gradle).
- `MOTAWERI_WORKER_TOKEN`: Populated in step 4 after registering a worker in the Owner Admin Panel.

## 3. Build Images, Restrict Network & Start the Stack
```bash
# Build Website Builder, Android Builder, Server, and Worker images
./scripts/self-hosted.sh build-images

# Verify tools and non-root isolation inside builder images
./scripts/self-hosted.sh verify-images

# Start the server first (fails closed if SESSION_SECRET or SOURCE_TOKEN_SECRET is missing/weak)
docker compose up -d motaweri-server

# Verify server health
curl -fsS http://127.0.0.1:3000/api/health
```

Register a worker in the web UI (**Owner Admin Panel → Build Workers**), copy the one-time `mwk_...` token into `MOTAWERI_WORKER_TOKEN` in `.env`, then start the socket proxy, worker, and Linux egress firewall:
```bash
docker compose up -d docker-socket-proxy motaweri-worker
sudo ./scripts/self-hosted.sh restrict-deps-egress
./scripts/self-hosted.sh status
```

## 4. Persistent Volumes, Socket Proxy & Sibling Container Mounts
- **`motaweri_data` (`/data`)**: Stores `motaweri-state.json`, atomic backup `motaweri-state.backup.json`, generated `workspaces/`, and verified `artifacts/`.
- **`/var/lib/motaweri-worker`**: Bind-mounted at the **exact same path** on host and worker container so sibling Docker build containers can resolve `/workspace`, `/out`, and `/deps-cache` mounts cleanly.
- **Socket isolation:** Only `docker-socket-proxy` mounts `/var/run/docker.sock:ro` on the internal-only `docker_proxy_net`, exposing strictly container/image lifecycle APIs (`EXEC`, `VOLUMES`, `NETWORKS`, `SWARM`, `SECRETS`, `BUILD`, `SYSTEM`, `AUTH` all disabled). Neither `motaweri-server`, `motaweri-worker`, nor build containers mount `/var/run/docker.sock`.
- **Stage 1 egress limit:** `motaweri-deps` disables inter-container communication (`enable_icc: false`), blocks metadata/control-plane hostnames via `--add-host`, disables npm lifecycle scripts, and pairs with `DOCKER-USER` iptables rules blocking RFC1918/metadata/non-443 traffic.

## 5. Stop, Logs, Backup & Restore
```bash
# View live logs
./scripts/self-hosted.sh logs motaweri-server
./scripts/self-hosted.sh logs motaweri-worker

# Graceful stop
./scripts/self-hosted.sh down

# Create timestamped SHA-256 verified backup of /data volume
./scripts/self-hosted.sh backup

# Restore backup (stops services, restores /data, fixes UID 1000 ownership, restarts)
./scripts/self-hosted.sh restore motaweri-backup-YYYYMMDD-HHMMSS.tar.gz
```

## 6. Recovery Behavior on Restart
- `GENERATING_CODE` interrupted by server restart transitions safely to `PAUSED` with a checkpoint.
- `BUILDING`/`TESTING` with an unexpired worker lease keeps the lease so a healthy running worker can finish and deliver.
- Expired leases are automatically re-queued while `buildAttempts < maxBuildAttempts`, or marked `FAILED` honestly once attempts are exhausted.
- Artifact uploads use deterministic idempotency keys (`X-Callback-Id`), preventing duplicate artifact entries on retry.
- `COMPLETED` is blocked until SHA-256 verification on disk succeeds.

## 7. Running Without Docker Compose (Direct Node.js)
```bash
npm install
npm run build
NODE_ENV=production PORT=3000 npm run start
```
In another terminal on a Docker-enabled host:
```bash
MOTAWERI_SERVER_URL="http://127.0.0.1:3000" \
MOTAWERI_WORKER_TOKEN="mwk_..." \
npm run worker
```
