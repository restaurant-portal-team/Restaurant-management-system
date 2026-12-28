#!/usr/bin/env bash
set -euo pipefail

# All three candidates were already built and Trivy-scanned on this runner.
# This script never reads AWS credentials or uses production resources.
cd "${GITHUB_WORKSPACE:-$(git rev-parse --show-toplevel)}"
export DAST_BACKEND_IMAGE=restaurant-ci:backend
export DAST_FRONTEND_IMAGE=restaurant-ci:frontend
export DAST_MIGRATION_IMAGE=restaurant-ci:migration
export DAST_POSTGRES_PASSWORD="$(openssl rand -hex 24)"
export DAST_MIGRATOR_PASSWORD="$(openssl rand -hex 24)"
export DAST_APP_PASSWORD="$(openssl rand -hex 24)"

project=restaurant-ci-dast
compose=(docker compose -p "$project" -f security/dast/compose.yml)
network="${project}_scan"
zap="ghcr.io/zaproxy/zaproxy@sha256:d0fa70b1d435b883ed66ab97f8b50a5406dc75e9fbaeef80a8884293c8f9437c"
probe="node@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d"

cleanup() {
    "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT

for image in "$DAST_BACKEND_IMAGE" "$DAST_FRONTEND_IMAGE" "$DAST_MIGRATION_IMAGE"; do
    docker image inspect "$image" >/dev/null
done

# Pull only pinned test dependencies, then run the locally built candidates.
docker pull "$zap"
docker pull "$probe"
"${compose[@]}" pull dast-db
"${compose[@]}" up -d --no-build --pull never

# Verify the actual backend has started and can reach its disposable DB.
docker run --rm \
    --network "$network" \
    --cap-drop ALL \
    --security-opt no-new-privileges \
    "$probe" node --input-type=module -e '
      const url = "http://restaurant-frontend:8080/api/v1/health";
      for (let i = 0; i < 60; i++) {
        try {
          const result = await fetch(url, {signal: AbortSignal.timeout(3000)});
          const body = await result.json();
          if (result.status === 200 && body.status === "ok" && body.database === "up") {
            console.log("DAST application and database ready");
            process.exit(0);
          }
        } catch {}
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
      console.error("DAST readiness check failed");
      process.exit(1);
    '

# No reports or scan-session artifacts are uploaded. Any failing ZAP exit
# status aborts this job before the main-only registry authentication steps.
docker run --rm \
    --network "$network" \
    --cap-drop ALL \
    --security-opt no-new-privileges \
    --mount "type=bind,source=$PWD/security/dast/zap-ci.yml,target=/zap/plan.yml,readonly" \
    "$zap" zap.sh \
    -cmd \
    -config autoupdate.checkOnStart=false \
    -autorun /zap/plan.yml

echo "DAST-PASS"
