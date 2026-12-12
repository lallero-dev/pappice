#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

version="$(tr -d '[:space:]' < VERSION)"
if [[ -z "$version" ]]; then
  echo "VERSION is empty" >&2
  exit 1
fi

target_os="${GOOS:-linux}"
target_arch="${GOARCH:-amd64}"
dist_dir="dist"
binary_suffix=""
package_binary="pappice"
if [[ "$target_os" == "windows" ]]; then
  binary_suffix=".exe"
  package_binary="pappice.exe"
fi
binary="$dist_dir/pappice-${target_os}-${target_arch}${binary_suffix}"
unsuffixed_binary="$dist_dir/pappice-${target_os}-${target_arch}"
archive_root="pappice-${version}-${target_os}-${target_arch}"
package_dir="$dist_dir/$archive_root"
archive="$dist_dir/$archive_root.tar.gz"
checksum="$archive.sha256"
legacy_binary="$dist_dir/pappice"
legacy_archive="$dist_dir/pappice-${target_os}-${target_arch}.tar.gz"
legacy_checksum="$legacy_archive.sha256"

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1"
  else
    shasum -a 256 "$1"
  fi
}

rm -rf "$package_dir" "$archive" "$checksum" "$binary" "$unsuffixed_binary" "$legacy_binary" "$legacy_archive" "$legacy_checksum"
mkdir -p "$dist_dir" "$package_dir"

CGO_ENABLED="${CGO_ENABLED:-0}" GOOS="$target_os" GOARCH="$target_arch" go build \
  -trimpath \
  -ldflags "-s -w -X main.version=$version" \
  -o "$binary" \
  ./cmd/pappice

install -m 0755 "$binary" "$package_dir/$package_binary"
for file in VERSION LICENSE README.md CHANGELOG.md SECURITY.md .env.example \
  docs/*.md benchmark/README.md assets/demo.gif internal/server/web/static/logo.svg \
  deploy/README.md deploy/docker/compose.yaml deploy/docker/pappice.env.example \
  deploy/nginx/pappice.conf.example deploy/systemd/pappice.env.example deploy/systemd/pappice.service
do
  mkdir -p "$package_dir/$(dirname "$file")"
  install -m 0644 "$file" "$package_dir/$file"
done

tar -C "$dist_dir" -czf "$archive" "$archive_root"
(cd "$dist_dir" && sha256_file "$(basename "$archive")" > "$(basename "$checksum")")

echo "Built $binary ($version, $target_os/$target_arch)"
echo "Built $archive"
echo "Built $checksum"
