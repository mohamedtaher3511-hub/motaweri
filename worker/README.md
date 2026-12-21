# MOTAWERI Self-Hosted Build Worker

Runs independently from the MOTAWERI orchestration server and executes untrusted Android and Website builds inside locked-down Docker containers.

## What Is NOT Free (Honest Disclosure)
Self-hosting removes mandatory paid cloud subscriptions (Google Cloud, Firebase, Cloud Run, mandatory GitHub Actions), **but it is not zero-cost**: you still pay for your own machine/VPS hardware, storage disks, electricity, internet bandwidth, backups, and optional domain/TLS certificates.

## Recommended Hardware Requirements
- **Website builds only:** 2 vCPU, 4 GB RAM, 20 GB free SSD, Linux x86_64/arm64, Docker Engine.
- **Android APK/AAB builds:** 4+ vCPU, 8–16 GB RAM, 50+ GB free SSD (Android SDK + Gradle caches), Linux x86_64, Docker Engine.

## 1. Build the Isolated Docker Images
Run from the repository root:

```bash
docker build -f worker/Dockerfile.website -t motaweri-builder-website:latest worker
docker build -f worker/Dockerfile.android -t motaweri-builder-android:latest worker
```

## 2. Register a Worker Token
1. Start the MOTAWERI server (`npm start`).
2. Sign in as the **Owner** in the web dashboard and open the **Owner Admin Panel → Build Workers**.
3. Register a worker (e.g. `home-linux-worker-1`) and copy the one-time `mwk_...` token immediately.
   *(Single-worker shortcut: you can alternatively set the same random string as `MOTAWERI_BUILD_WORKER_TOKEN` on the server and `MOTAWERI_WORKER_TOKEN` on the worker.)*

## 3. Start the Worker Process
```bash
export MOTAWERI_SERVER_URL="https://your-motaweri-server.example"
export MOTAWERI_WORKER_NAME="home-linux-worker-1"
export MOTAWERI_WORKER_TOKEN="mwk_..."
# Stage 1 (dependency prep only) allows bridge or none; Stage 2 (build/test) is always forced to none.
export MOTAWERI_DOCKER_DEPS_NETWORK="bridge"
export MOTAWERI_DEPS_TIMEOUT_SEC="420"
export MOTAWERI_BUILD_TIMEOUT_SEC="900"
npm run worker
```

## Security Controls Applied Per Build Container
- `--user 1000:1000` (non-root execution)
- `--cap-drop=ALL` & `--security-opt=no-new-privileges`
- `--read-only` root filesystem with bounded `/tmp` & `/home/builder` tmpfs
- `--network=none` by default
- `--cpus`, `--memory`, `--memory-swap`, `--pids-limit`, and hard timeout with `docker rm -f` cleanup
- Explicit per-job `/workspace` and `/out` bind mounts ONLY — **never** mounts the Docker socket or host secrets (`GEMINI_API_KEY`, session secrets, worker tokens).
- If Docker daemon or required builder image is missing, the worker reports `UNAVAILABLE` and refuses to claim any job.

## Backup & Restore
- Server persistent state lives in `${MOTAWERI_DATA_DIR:-./.motaweri-data}/`:
  - `motaweri-state.json` (plus automatic atomic snapshot `motaweri-state.backup.json`)
  - `workspaces/` (generated source trees)
  - `artifacts/` (verified source archives, APKs, AABs, website dist archives, build reports)
- Back up the entire `.motaweri-data/` directory periodically using `tar -czf motaweri-backup-$(date +%F).tar.gz .motaweri-data`.
- To restore, stop the server, extract `.motaweri-data/`, and start the server (`recoverInterruptedJobs()` and `recoverExpiredLeases()` run automatically on boot).

## Honest Limitations
- **Android release signing:** Debug APKs use disposable debug keys. Play Store release signing for APK/AAB requires an owner-held keystore stored safely outside generated code and outside this repository.
- **Offline dependency caches (`--network=none`):** Pre-populate Gradle/npm caches inside custom derived builder images if you want strictly offline builds; otherwise operators must explicitly opt in to `MOTAWERI_DOCKER_NETWORK=bridge` on a firewalled VLAN.
