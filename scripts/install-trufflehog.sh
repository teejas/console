#!/bin/sh
set -eu

version=3.99.9
release_url="https://github.com/trufflesecurity/trufflehog/releases/download/v${version}"
archive="trufflehog_${version}_linux_amd64.tar.gz"
checksum=12050095c8063bf4d34f9f6cbce6ba9fa8d0deea9d503d0570364feba093658e
checksum_source="${release_url}/trufflehog_${version}_checksums.txt"
if [ "$(uname -s)" != Linux ] || [ "$(uname -m)" != x86_64 ]; then
  echo 'This CI installer requires Linux x86_64.' >&2
  exit 1
fi
install_dir=${1:?Pass an installation directory}
work_dir=$(mktemp -d)
trap 'rm -rf "$work_dir"' EXIT HUP INT TERM
curl --fail --silent --show-error --location --retry 3 \
  "${release_url}/${archive}" \
  --output "$work_dir/$archive"
if ! printf '%s  %s\n' "$checksum" "$work_dir/$archive" | sha256sum --check --status; then
  echo "Checksum mismatch for ${archive} (pinned from ${checksum_source})." >&2
  exit 1
fi
mkdir -p "$install_dir"
tar -xzf "$work_dir/$archive" -C "$work_dir" trufflehog
install -m 755 "$work_dir/trufflehog" "$install_dir/trufflehog"
"$install_dir/trufflehog" --version
