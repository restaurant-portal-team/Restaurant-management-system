#!/usr/bin/env bash
# Builds, tests and scans the release images, or pushes images that passed. Started only by scripts/restonex.ps1.
# The same gates, pinned tools and build targets as .github/workflows/ci.yml; a test compares both files.
# Nothing here reads AWS credentials before the push. Every failure ends the worker.
set -Eeuo pipefail
umask 077

npm_token=${RX_NPM_TOKEN:-}
unset RX_NPM_TOKEN
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL='*' AWS_PAGER=''

node_image='node@sha256:6f7b03f7c2c8e2e784dcf9295400527b9b1270fd37b7e9a7285cf83b6951452d'
semgrep_image='semgrep/semgrep@sha256:2408c330d17e5454690bb878ecbe48161ca20dca131c763128f0dc4b01e27d40'
trivy_image='aquasec/trivy@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36'
engine_url='https://binaries.prisma.sh/all_commits/d1b3f377ca835d73fd50954a5e22128b9ebdd6b8/debian-openssl-3.0.x/schema-engine.gz'
engine_sha='7116e00278a793ee13db6f0a732c1aaec10f795a37bc02e3a7df3b06b2f1311f'

# Windows paths for Docker; the shell uses them too.
source=$RX_WORK/source
cd "$RX_WORK"

die() {
  echo "FAIL: $*" >&2
  exit 1
}

image_id() {
  docker image inspect --format '{{.Id}}' "$1" | tr -d '\r'
}

fetch_engine() {
  [ ! -f engine/schema-engine ] || return 0
  mkdir -p engine
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --retry 3 "$engine_url" -o engine.gz
  gzip -dc engine.gz >engine/schema-engine
  rm -f engine.gz
  echo "$engine_sha *engine/schema-engine" | sha256sum --check --strict --quiet
}

# build CONTEXT TARGET TAG [OPTIONS]. Attestations are off, so that every tag is one plain image with one digest.
build() (
  context=$1 target=$2 tag=$3
  shift 3
  if [ "$context" = backend ]; then
    fetch_engine
    printf -v RESTAURANT_NPM_BUILD_AUTH '@zainab-mujahid:registry=https://npm.pkg.github.com\n//npm.pkg.github.com/:_authToken=%s\n' "$npm_token"
    export RESTAURANT_NPM_BUILD_AUTH
    set -- "$@" --secret id=npmrc,env=RESTAURANT_NPM_BUILD_AUTH --build-context "prisma_engine=$RX_WORK/engine"
  fi
  docker buildx build --platform linux/amd64 --provenance=false --sbom=false --progress plain \
    --label "org.opencontainers.image.revision=$RX_COMMIT" --label "restonex.release=$RX_RELEASE" \
    --target "$target" --load -t "$tag" "$@" "$source/$context" >build.log 2>&1 || {
    tail -n 60 build.log
    die "the build of $context ($target) failed"
  }
  rm -f build.log
  echo "PASS: built $context ($target)"
)

# The first build of each project ignores old layers, so it contains current system packages; the next ones share it.
step_images() {
  build frontend runtime restaurant-ci:frontend ${RX_BUILD_OPTIONS---no-cache}
  build backend runtime-distroless restaurant-ci:backend ${RX_BUILD_OPTIONS---no-cache}
  build backend migration-distroless restaurant-ci:migration
}

step_backend() {
  build backend ci-check restaurant-backend:ci
  echo 'PASS: backend lint, typecheck, tests and build'
}

# The source goes through standard input: dependencies are never written to a Windows folder.
step_frontend() {
  tar -C "$source/frontend" -cf - . | docker run --rm -i -e CI=true -w /app "$node_image" sh -ec '
    tar -xf - --no-same-owner
    npm ci --ignore-scripts --no-audit --no-fund
    npm run lint
    npm run typecheck
    npm test
    VITE_API_BASE_URL=/api/v1 npm run build
  ' >frontend.log 2>&1 || {
    tail -n 60 frontend.log
    die 'the frontend checks failed'
  }
  echo 'PASS: frontend lint, typecheck, tests and build'
}

step_sast() {
  docker run --rm --cap-drop ALL --security-opt no-new-privileges \
    --mount "type=bind,source=$source/frontend/src,target=/src/frontend,readonly" \
    --mount "type=bind,source=$source/backend/src,target=/src/backend,readonly" \
    "$semgrep_image" semgrep scan --config p/owasp-top-ten --config p/typescript --exclude '**/generated/**' \
    --metrics=off --jobs 2 --timeout 60 --error --strict /src/frontend /src/backend >sast.log 2>&1 || {
    tail -n 60 sast.log
    die 'the source code scan failed'
  }
  echo 'PASS: source code scan (Semgrep)'
}

step_scan() {
  local component folder="$RX_WORK/scan"
  local run=(docker run --rm --cap-drop ALL --security-opt no-new-privileges --mount "type=bind,source=$folder,target=/scan,readonly")
  local trivy=("${run[@]}" --mount 'type=volume,source=restaurant-trivy-cache,target=/root/.cache/trivy' "$trivy_image" image --input /scan/image.tar --no-progress)
  for component in frontend backend migration; do
    mkdir -p "$folder"
    docker image save -o "$folder/image.tar" "restaurant-ci:$component"
    "${trivy[@]}" --quiet --offline-scan --scanners vuln --severity HIGH,CRITICAL --list-all-pkgs --format json --exit-code 0 \
      >"$folder/vulnerabilities.json" || die "the vulnerability scanner failed for $component"
    # The rule of the approved source decides, including the end of its temporary exception.
    "${run[@]}" --network none --mount "type=bind,source=$source/.github/scripts,target=/rules,readonly" --entrypoint python3 "$semgrep_image" \
      -I /rules/verify-trivy-report.py /scan/vulnerabilities.json "$component" || die "the vulnerability gate blocked the $component image"
    "${trivy[@]}" --quiet --scanners secret --exit-code 1 --format json --output /dev/null || die "the secret scan blocked the $component image"
    rm -rf "$folder"
    echo "PASS: $component image scanned for vulnerabilities and secrets (Trivy)"
  done
}

# The script of the pipeline runs unchanged. Docker for Windows does not know the shell paths that it mounts.
step_dast() (
  docker() {
    local arguments=() item
    for item in "$@"; do arguments+=("${item/source=$PWD\//source=$(cygpath -m "$PWD")/}"); done
    command docker "${arguments[@]}"
  }
  export -f docker
  GITHUB_WORKSPACE=$source bash "$source/security/dast/run-ci.sh" >dast.log 2>&1 || {
    tail -n 60 dast.log
    die 'the security test of the running application failed'
  }
  echo 'PASS: security test of the running application (OWASP ZAP)'
)

# Tags are immutable in the registry; a tag that an interrupted run already pushed is kept.
push_images() {
  local entry component id repository tag remote
  DOCKER_HOST=$(docker context inspect --format '{{.Endpoints.docker.Host}}' | tr -d '\r')
  export DOCKER_HOST DOCKER_CONFIG="$RX_WORK/docker"
  mkdir -p docker
  aws ecr get-login-password --region "$RX_REGION" |
    docker login --username AWS --password-stdin "$RX_REGISTRY" >/dev/null 2>&1 || die 'registry login failed'
  : >pushed-digests
  for entry in $RX_IMAGE_IDS; do
    component=${entry%%=*} id=${entry#*=}
    [ "$(image_id "$id")" = "$id" ] || die "the tested $component image is missing"
    repository=restaurant-prod-$component tag=app-$RX_RELEASE
    if [ "$component" = migration ]; then repository=restaurant-prod-backend tag=migration-$RX_RELEASE; fi
    aws ecr list-images --region "$RX_REGION" --repository-name "$repository" \
      --query 'imageIds[].[imageTag]' --output text | tr -d '\r' >registry-tags.txt
    if grep -Fxq "$tag" registry-tags.txt; then echo "PASS: $component image is already in the registry"; continue; fi
    remote="$RX_REGISTRY/$repository:$tag"
    docker tag "$id" "$remote"
    docker push "$remote" | tr -d '\r' >push.log
    sed -n "s/^.*digest: \(sha256:[a-f0-9]\{64\}\) .*$/$component=\1/p" push.log >>pushed-digests
    grep -q "^$component=" pushed-digests || die "no digest for the pushed $component image"
    echo "PASS: $component image pushed"
  done
}

if [ "$RX_MODE" = push ]; then
  push_images
  echo 'RELEASE-PUSH-PASS'
  exit 0
fi

for step in $RX_STEPS; do
  case "$step" in
    images | backend | frontend | sast | scan | dast) "step_$step" ;;
    *) die "unknown step $step" ;;
  esac
done
: >image-ids
for component in backend frontend migration; do
  id=$(image_id "restaurant-ci:$component")
  [[ "$id" =~ ^sha256:[a-f0-9]{64}$ ]] || die "the $component image is missing"
  echo "$component=$id" >>image-ids
done
echo 'RELEASE-GATES-PASS'
