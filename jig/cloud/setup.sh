#!/usr/bin/env bash
# Setup for a jig cloud worker (a routine-fired Claude Code cloud session). Two uses:
#
#   setup.sh              the cloud environment's setup script: paste this file into the environment's
#                         "Setup script" field. It puts Node <major> at /opt/node<major> and first on PATH (the
#                         image ships Node 20-22). It runs before the session checks out its branch, so it
#                         installs no dependencies, and it always exits 0: a setup script that fails stops the
#                         session from starting, and the worker would then report nothing.
#   setup.sh --checkout   run by the worker from the repository root, after `dispatch-cloud.mjs start` has
#                         checked out its branch: the same Node step, then the `ci.install` command, the
#                         lockfile's version of each `verify.lockPeers` package that install leaves out, and
#                         the dummy .env that the `verify.buildEnv` adapter writes. It exits non-zero on the
#                         first failure.
#
# <major> is the major of jig.config.json `ci.nodeVersion` when the working directory holds that file and a node
# to read it with, else JIG_NODE_MAJOR, else 24.
#   --dry-run             prints the actions instead of taking them.
#
# Exit codes: 0 done (always, without --checkout), 1 a --checkout action failed, 2 usage.
set -uo pipefail

config() {
  node -e 'const c = require("./jig.config.json"); const v = process.argv[1].split(".").reduce((o, k) => (o == null ? o : o[k]), c); process.stdout.write(v == null ? "" : String(v));' "$1"
}

NODE_MAJOR="${JIG_NODE_MAJOR:-24}"
if [[ -f jig.config.json ]] && command -v node >/dev/null 2>&1; then
  configured="$(config ci.nodeVersion 2>/dev/null || true)"
  [[ "$configured" =~ ^([0-9]+) ]] && NODE_MAJOR="${BASH_REMATCH[1]}"
fi
NODE_DIR="/opt/node$NODE_MAJOR"
NODE_DIST="https://nodejs.org/dist/latest-v$NODE_MAJOR.x"

checkout=0
dry=0
for arg in "$@"; do
  case "$arg" in
    --checkout) checkout=1 ;;
    --dry-run) dry=1 ;;
    *) echo "setup.sh: unknown argument $arg (expected --checkout, --dry-run)" >&2; exit 2 ;;
  esac
done

say() { printf 'setup: %s\n' "$*"; }
would() { printf 'would: %s\n' "$*"; }

node_arch() {
  case "$(uname -m)" in
    x86_64 | amd64) echo x64 ;;
    aarch64 | arm64) echo arm64 ;;
    *) return 1 ;;
  esac
}

# Downloads the newest Node $NODE_MAJOR release, checks it against the release's SHASUMS256.txt, unpacks it to
# $NODE_DIR and puts it first on PATH for login shells and the binaries in /usr/local/bin.
install_node() {
  if [[ -x "$NODE_DIR/bin/node" && "$("$NODE_DIR/bin/node" --version 2>/dev/null)" == "v$NODE_MAJOR."* ]]; then
    say "Node $("$NODE_DIR/bin/node" --version) is already at $NODE_DIR"
  else
    local arch tmp line file
    arch="$(node_arch)" || { say "no Node build for $(uname -m)"; return 1; }
    if (( dry )); then
      would "download the newest node-v$NODE_MAJOR.*-linux-$arch.tar.xz from $NODE_DIST, check it against SHASUMS256.txt, and unpack it to $NODE_DIR"
    else
      tmp="$(mktemp -d)"
      curl -fsSL --connect-timeout 20 --max-time 60 --retry 2 "$NODE_DIST/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt" || { rm -rf "$tmp"; return 1; }
      line="$(grep -E "  node-v$NODE_MAJOR\.[0-9]+\.[0-9]+-linux-$arch\.tar\.xz$" "$tmp/SHASUMS256.txt" | head -n 1)"
      [[ -n "$line" ]] || { say "SHASUMS256.txt names no linux-$arch tarball"; rm -rf "$tmp"; return 1; }
      file="${line##* }"
      curl -fsSL --connect-timeout 20 --max-time 180 --retry 2 "$NODE_DIST/$file" -o "$tmp/$file" \
        && (cd "$tmp" && printf '%s\n' "$line" | sha256sum -c --status) \
        && mkdir -p "$NODE_DIR" \
        && tar -xJf "$tmp/$file" -C "$NODE_DIR" --strip-components=1 \
        || { say "downloading or unpacking $file failed"; rm -rf "$tmp"; return 1; }
      rm -rf "$tmp"
      say "Node $("$NODE_DIR/bin/node" --version) unpacked to $NODE_DIR"
    fi
  fi
  if (( dry )); then
    would "link node, npm and npx from $NODE_DIR/bin into /usr/local/bin and prepend $NODE_DIR/bin to PATH in /etc/profile.d/jig-node.sh"
    return 0
  fi
  if [[ -w /usr/local/bin ]]; then
    for bin in node npm npx; do ln -sf "$NODE_DIR/bin/$bin" "/usr/local/bin/$bin"; done
  fi
  if [[ -d /etc/profile.d && -w /etc/profile.d ]]; then
    printf 'export PATH="%s/bin:$PATH"\n' "$NODE_DIR" > /etc/profile.d/jig-node.sh
  fi
}

if ! install_node; then
  if (( checkout )); then
    say "Node $NODE_MAJOR is not installed; carrying on with $(node --version 2>/dev/null || echo 'no node')"
  else
    say "Node $NODE_MAJOR is not installed; the session starts on the image's Node"
    exit 0
  fi
fi
(( checkout )) || exit 0

[[ -f package-lock.json && -f jig.config.json ]] || { say "--checkout runs from the repository root (no package-lock.json and jig.config.json here)"; exit 1; }
[[ -x "$NODE_DIR/bin/node" ]] && export PATH="$NODE_DIR/bin:$PATH"

locked() {
  node -e 'const p = require("./package-lock.json").packages?.["node_modules/" + process.argv[1]]; process.stdout.write(p?.version ?? "");' "$1"
}
peers="$(config verify.lockPeers | tr ',' ' ')"
build_env="$(config verify.buildEnv)"
install="$(config ci.install)"
[[ -n "$install" ]] || { say "jig.config.json names no ci.install command"; exit 1; }

if (( dry )); then
  would "$install, then restore package-lock.json"
else
  bash -c "$install" || { say "installing the dependencies failed"; exit 1; }
  git checkout -- package-lock.json 2>/dev/null || true
fi

for peer in $peers; do
  version="$(locked "$peer")"
  [[ -n "$version" ]] || { say "package-lock.json pins no $peer; skipping it"; continue; }
  if (( dry )); then
    would "npm install $peer@$version --no-save --legacy-peer-deps, when $peer does not resolve after the install"
  elif ! node -e 'require.resolve(process.argv[1] + "/package.json")' "$peer" 2>/dev/null; then
    npm install "$peer@$version" --no-save --legacy-peer-deps --no-audit --no-fund || { say "installing $peer@$version failed"; exit 1; }
  fi
done

if [[ -n "$build_env" ]]; then
  if (( dry )); then
    would "$build_env write (a dummy .env; refused, and left alone, when the checkout has its own)"
  else
    rc=0
    bash -c "$build_env write" || rc=$?
    case "$rc" in
      0) say "wrote the dummy .env" ;;
      3) say "the checkout has its own env file; left it alone" ;;
      *) say "$build_env write failed (exit $rc)"; exit 1 ;;
    esac
  fi
fi
(( dry )) || say "the checkout is ready"
