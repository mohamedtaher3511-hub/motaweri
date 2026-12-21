# MOTAWERI Self-Hosted Architecture Guide

MOTAWERI runs as an independent, self-hosted Node.js/Express + React/Vite server with **zero mandatory dependency** on Google Cloud, Firebase, Cloud Run, or paid services.

## 1. Local / Self-Hosted Installation
```bash
bun install        # or npm install
bun run build      # builds frontend into dist/
NODE_ENV=production PORT=3000 bun run start
```

## 2. Configuration (`.env`)
Copy `.env.example` to `.env` and configure only what you use:
- `OWNER_ACCESS_CODE`: Enables passcode protection on Owner login (`POST /api/auth/login`).
- `MOTAWERI_DATA_DIR`: Persistent directory for atomic JSON state, isolated client workspaces, and verified source archives (defaults to `./.motaweri-data`).
- **Modular AI Provider (`BANJAR_AI_PROVIDER`):**
  - `gemini` (or `auto` when `GEMINI_API_KEY` is set): uses `@google/genai` Interactions API (`BANJAR_GEMINI_MODEL`, default `gemini-helium`).
  - `local` (or `auto` when `LOCAL_AI_BASE_URL` + `LOCAL_AI_MODEL` are set without Gemini): calls any self-hosted OpenAI-compatible server (Ollama, llama.cpp, vLLM). MOTAWERI never claims a local model is running unless explicitly configured.
  - When neither is configured, BANJAR transparently labels generated starter files as `fallback`.
- `MOTAWERI_BUILD_WORKER_TOKEN`: Shared Bearer token authenticating isolated build worker callbacks (`POST /api/agent/jobs/:jobId/report-build`).

## 3. Isolated Build Pipeline
1. After consultation and PRD approval, BANJAR generates validated source files inside `.motaweri-data/workspaces/<projectId>/<jobId>/` and packs a `.tar.gz` archive with a real `SHA-256` checksum.
2. Static source checks run immediately. If no real Android/Website build worker has executed, job status stays honestly at **`BUILD_QUEUED`** (never `BUILDING` or `COMPLETED`).
3. `.github/workflows/build-generated-project.yml` (or your own self-hosted Docker/Linux worker) downloads the verified `.tar.gz`, verifies SHA-256, blocks path traversal/symlinks on extraction, runs real Gradle/Vite builds and tests, and uploads artifacts + `build-report.json`.

## 4. Persistence, Recovery & Backups
- All accounts, projects, jobs, checkpoints, messages, and quotas are written atomically (temp file + rename) to `$MOTAWERI_DATA_DIR/motaweri-state.json`.
- On restart, any job interrupted during `GENERATING_CODE`, `BUILDING`, or `TESTING` is recovered cleanly as `PAUSED` with a checkpoint so it can be resumed or retried.
- **Backups:** Periodically snapshot the entire `$MOTAWERI_DATA_DIR` directory (e.g., `tar -czf motaweri-backup-$(date +%F).tar.gz .motaweri-data`).

## 5. Updates & Security Checklist
- Keep `OWNER_ACCESS_CODE`, `SESSION_SECRET`, `GEMINI_API_KEY`, and `MOTAWERI_BUILD_WORKER_TOKEN` exclusively in server environment variables (never in client bundles or generated client projects).
- Serve behind a TLS reverse proxy (Caddy or Nginx) for public HTTPS access from Android devices.
- Pull updates, run `bun install && bun run lint && bun run build`, then restart the server process.
