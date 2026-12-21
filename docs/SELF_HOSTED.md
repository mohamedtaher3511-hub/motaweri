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
- `SESSION_SECRET`: Strong random string for signing user sessions.
- `SOURCE_TOKEN_SECRET`: Strong random string for signing short-lived source archive tokens.
- `GEMINI_API_KEY` (or `LOCAL_AI_BASE_URL` + `LOCAL_AI_MODEL` for Ollama/llama.cpp/vLLM).
- `MOTAWERI_DOCKER_DEPS_NETWORK=bridge` (Stage 1 dependency preparation only; Stage 2 build is always forced to `--network none`).
- `MOTAWERI_WORKER_TOKEN`: Populated in step 4 after registering a worker in the Owner Admin Panel.

## 3. Build Images & Start the Stack
```bash
# Build Website Builder, Android Builder, Server, and Worker images
./scripts/self-hosted.sh build-images

# Verify tools and non-root isolation inside builder images
./scripts/self-hosted.sh verify-images

# Start the server first
docker compose up -d motaweri-server

# Verify server health
curl -fsS http://127.0.0.1:3000/api/health
```

Register a worker in the web UI (**Owner Admin Panel → Build Workers**), copy the one-time `mwk_...` token into `MOTAWERI_WORKER_TOKEN` in `.env`, then start the worker:
```bash
docker compose up -d motaweri-worker
./scripts/self-hosted.sh status
```

## 4. Persistent Volumes & Sibling Container Mounts
- **`motaweri_data` (`/data`)**: Stores `motaweri-state.json`, atomic backup `motaweri-state.backup.json`, generated `workspaces/`, and verified `artifacts/`.
- **`/var/lib/motaweri-worker`**: Bind-mounted at the **exact same path** on host and worker container so sibling Docker build containers can resolve `/workspace`, `/out`, and `/deps-cache` mounts cleanly.
- The **web server never mounts `/var/run/docker.sock`**, and **untrusted build containers never mount `/var/run/docker.sock` or platform secrets**.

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
