#!/usr/bin/env bash
set -euo pipefail
: "${IMAGE_REPO:?Set IMAGE_REPO to the Docker Hub repository to push to, e.g. youruser/ialarm-mqtt}"
PACKAGE_VERSION=$(cat package.json \
  | grep version \
  | head -1 \
  | awk -F: '{ print $2 }' \
  | sed 's/[",]//g' \
  | tr -d '[[:space:]]')
docker buildx build --platform linux/amd64,linux/arm64,linux/arm/v7,linux/arm/v6 -t "$IMAGE_REPO:latest" -t "$IMAGE_REPO:$PACKAGE_VERSION" . --push
