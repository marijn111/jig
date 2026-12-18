#!/usr/bin/env bash
set -euo pipefail
out="${1:?usage: prepare.sh <artifact path>}"
mkdir -p "$(dirname "$out")"
printf "jig needs no prepared files\n" > "$out"
