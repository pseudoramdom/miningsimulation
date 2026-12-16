#!/bin/sh
set -eu

if [ "$#" -ne 1 ]; then
    echo "Usage: $0 OUTPUT_DIRECTORY" >&2
    exit 1
fi

project_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
mkdir -p -- "$1"
output_dir=$(CDPATH= cd -- "$1" && pwd)

em++ -O3 -std=c++20 -fexceptions -ffile-prefix-map="$project_dir"=. \
    "$project_dir/fork_race.cpp" \
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sENVIRONMENT=web,worker,node \
    -sINVOKE_RUN=0 -sEXIT_RUNTIME=0 -sEXPORTED_RUNTIME_METHODS=callMain,stackSave,stackRestore \
    -sALLOW_MEMORY_GROWTH=1 -sFILESYSTEM=0 \
    -o "$output_dir/fork-race-engine.mjs"
cp "$project_dir/web/wasm-runner.mjs" "$output_dir/"
