#!/usr/bin/env bash
set -euo pipefail
: "${IMAGE_REPO:?Set IMAGE_REPO to the Docker Hub repository to push to, e.g. youruser/ialarm-mqtt}"
docker buildx build --platform linux/amd64,linux/arm64,linux/arm/v7,linux/arm/v6 -t "$IMAGE_REPO:dev" . --push
