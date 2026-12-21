#!/usr/bin/env bash
set -euo pipefail

# MOTAWERI Self-Hosted Deployment Helper (Phase 3)
# Usage:
#   ./scripts/self-hosted.sh preflight
#   ./scripts/self-hosted.sh build-images
#   ./scripts/self-hosted.sh verify-images
#   ./scripts/self-hosted.sh up
#   ./scripts/self-hosted.sh down
#   ./scripts/self-hosted.sh status
#   ./scripts/self-hosted.sh logs [service]
#   ./scripts/self-hosted.sh backup [output.tar.gz]
#   ./scripts/self-hosted.sh restore <backup.tar.gz>

CMD="${1:-preflight}"
WEBSITE_IMAGE="${MOTAWERI_DOCKER_WEBSITE_IMAGE:-motaweri-builder-website:latest}"
ANDROID_IMAGE="${MOTAWERI_DOCKER_ANDROID_IMAGE:-motaweri-builder-android:latest}"
DATA_VOLUME="${MOTAWERI_DATA_VOLUME:-motaweri_data}"

require_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    echo "ERROR: docker is not installed on this host." >&2
    exit 1
  fi
  if ! docker info >/dev/null 2>&1; then
    echo "ERROR: docker daemon is not reachable." >&2
    exit 1
  fi
  if ! docker compose version >/dev/null 2>&1; then
    echo "ERROR: docker compose v2 plugin is required." >&2
    exit 1
  fi
}

case "$CMD" in
  preflight)
    echo "=== MOTAWERI Host Preflight ==="
    uname -a
    echo "CPU cores: $(nproc)"
    free -h || true
    df -h . || true
    for tool in docker node npm python3 tar sha256sum curl java gradle apksigner jarsigner aapt2 sdkmanager; do
      if command -v "$tool" >/dev/null 2>&1; then
        printf "  [OK] %s -> %s\n" "$tool" "$(command -v "$tool")"
      else
        printf "  [MISSING] %s\n" "$tool"
      fi
    done
    if command -v docker >/dev/null 2>&1; then
      docker compose version || echo "  [MISSING] docker compose v2"
      if docker info --format '{{.SecurityOptions}}' 2>/dev/null | grep -qi rootless; then
        echo "  [OK] Docker Engine is running in ROOTLESS mode (recommended)"
      else
        echo "  [WARN] Docker Engine is NOT rootless; consider rootless Docker or a dedicated worker VM"
      fi
    else
      echo "  [MISSING] docker compose v2"
    fi
    ;;

  build-images)
    require_docker
    echo "Building isolated Website Builder image: $WEBSITE_IMAGE"
    docker build -f worker/Dockerfile.website -t "$WEBSITE_IMAGE" worker
    echo "Building isolated Android Builder image: $ANDROID_IMAGE"
    docker build -f worker/Dockerfile.android -t "$ANDROID_IMAGE" worker
    echo "Building MOTAWERI Server and Worker images..."
    docker compose build motaweri-server motaweri-worker
    ;;

  verify-images)
    require_docker
    echo "=== Verifying Website Builder ($WEBSITE_IMAGE) ==="
    docker run --rm --network none --user 1000:1000 --cap-drop=ALL --security-opt=no-new-privileges --read-only \
      "$WEBSITE_IMAGE" sh -c 'id && node -v && npm -v && tar --version | head -n1'
    echo "=== Verifying Android Builder ($ANDROID_IMAGE) ==="
    docker run --rm --network none --user 1000:1000 --cap-drop=ALL --security-opt=no-new-privileges --read-only \
      "$ANDROID_IMAGE" sh -c 'id && java -version 2>&1 | head -n1 && gradle --version | head -n3 && which sdkmanager aapt2 apksigner'
    ;;

  up)
    require_docker
    if [ ! -f .env ]; then
      echo "ERROR: .env file missing. Copy .env.example to .env and configure secrets first." >&2
      exit 1
    fi
    docker compose up -d
    docker compose ps
    ;;

  down)
    require_docker
    docker compose down
    ;;

  status)
    require_docker
    docker compose ps
    curl -fsS "http://127.0.0.1:${MOTAWERI_HTTP_PORT:-3000}/api/health" && echo "" || echo "Server health check failed"
    ;;

  logs)
    require_docker
    docker compose logs -f --tail=100 "${2:-}"
    ;;

  backup)
    require_docker
    OUT="${2:-motaweri-backup-$(date +%Y%m%d-%H%M%S).tar.gz}"
    PROJECT_VOL=$(docker volume ls --format '{{.Name}}' | grep -E "${DATA_VOLUME}$" | head -n1 || true)
    if [ -z "$PROJECT_VOL" ]; then
      echo "ERROR: persistent data volume matching *${DATA_VOLUME} not found." >&2
      exit 1
    fi
    docker run --rm -v "${PROJECT_VOL}:/data:ro" -v "$(pwd):/backup" alpine:3.20 \
      tar -czf "/backup/${OUT}" -C /data .
    sha256sum "$OUT"
    echo "Backup created: $OUT"
    ;;

  restore)
    require_docker
    ARCHIVE="${2:-}"
    if [ -z "$ARCHIVE" ] || [ ! -f "$ARCHIVE" ]; then
      echo "ERROR: provide an existing backup .tar.gz path." >&2
      exit 1
    fi
    PROJECT_VOL=$(docker volume ls --format '{{.Name}}' | grep -E "${DATA_VOLUME}$" | head -n1 || true)
    if [ -z "$PROJECT_VOL" ]; then
      echo "ERROR: persistent data volume matching *${DATA_VOLUME} not found." >&2
      exit 1
    fi
    echo "Stopping server and worker before restoring..."
    docker compose stop motaweri-worker motaweri-server
    docker run --rm -v "${PROJECT_VOL}:/data" -v "$(realpath "$ARCHIVE"):/backup.tar.gz:ro" alpine:3.20 \
      sh -c 'rm -rf /data/* && tar -xzf /backup.tar.gz -C /data && chown -R 1000:1000 /data'
    docker compose up -d motaweri-server motaweri-worker
    echo "Restore completed and services restarted."
    ;;

  restrict-deps-egress)
    require_docker
    SUBNET="${MOTAWERI_DEPS_SUBNET:-172.30.1.0/24}"
    if ! command -v iptables >/dev/null 2>&1; then
      echo "ERROR: iptables is required on the Linux host to enforce egress firewall rules." >&2
      exit 1
    fi
    echo "Applying DOCKER-USER egress restrictions for Stage 1 network ($SUBNET)..."
    # Remove any prior identical rules so re-running stays idempotent
    for cidr in 10.0.0.0/8 100.64.0.0/10 127.0.0.0/8 169.254.0.0/16 172.16.0.0/12 192.168.0.0/16 224.0.0.0/4; do
      iptables -D DOCKER-USER -s "$SUBNET" -d "$cidr" -j DROP 2>/dev/null || true
    done
    iptables -D DOCKER-USER -s "$SUBNET" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT 2>/dev/null || true
    iptables -D DOCKER-USER -s "$SUBNET" -p udp --dport 53 -j ACCEPT 2>/dev/null || true
    iptables -D DOCKER-USER -s "$SUBNET" -p tcp --dport 53 -j ACCEPT 2>/dev/null || true
    iptables -D DOCKER-USER -s "$SUBNET" -p tcp --dport 443 -j ACCEPT 2>/dev/null || true
    iptables -D DOCKER-USER -s "$SUBNET" -j DROP 2>/dev/null || true
    # Insert bottom-up so evaluation order is: private/special DROP -> ESTABLISHED/DNS/HTTPS ACCEPT -> final DROP
    iptables -I DOCKER-USER 1 -s "$SUBNET" -j DROP
    iptables -I DOCKER-USER 1 -s "$SUBNET" -p tcp --dport 443 -j ACCEPT
    iptables -I DOCKER-USER 1 -s "$SUBNET" -p tcp --dport 53 -j ACCEPT
    iptables -I DOCKER-USER 1 -s "$SUBNET" -p udp --dport 53 -j ACCEPT
    iptables -I DOCKER-USER 1 -s "$SUBNET" -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
    for cidr in 224.0.0.0/4 192.168.0.0/16 172.16.0.0/12 169.254.0.0/16 127.0.0.0/8 100.64.0.0/10 10.0.0.0/8; do
      iptables -I DOCKER-USER 1 -s "$SUBNET" -d "$cidr" -j DROP
    done
    if [ -n "${MOTAWERI_DEPS_SUBNET_V6:-}" ] && command -v ip6tables >/dev/null 2>&1; then
      ip6tables -D DOCKER-USER -s "$MOTAWERI_DEPS_SUBNET_V6" -j DROP 2>/dev/null || true
      ip6tables -I DOCKER-USER 1 -s "$MOTAWERI_DEPS_SUBNET_V6" -j DROP
      echo "Applied IPv6 DROP rule for $MOTAWERI_DEPS_SUBNET_V6."
    elif command -v ip6tables >/dev/null 2>&1; then
      echo "Note: IPv6 is disabled on motaweri-deps (enable_ipv6: false). Set MOTAWERI_DEPS_SUBNET_V6 to add explicit ip6tables DROP rules."
    fi
    echo "Applied egress rules: only DNS (53) and HTTPS (443) to public internet allowed from $SUBNET."
    ;;

  *)
    echo "Unknown command: $CMD" >&2
    echo "Valid commands: preflight | build-images | verify-images | restrict-deps-egress | up | down | status | logs | backup | restore" >&2
    exit 1
    ;;
esac
