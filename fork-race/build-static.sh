#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
output=${1:-"$root/dist"}
mkdir -p "$output"
output=$(CDPATH= cd -- "$output" && pwd)
"$root/build-wasm.sh" "$output"
cp -R "$root/web/." "$output/"
cp "$root/../LICENSE" "$output/LICENSE.txt"
python3 "$root/scripts/embed_study.py" "$output/index.html"
