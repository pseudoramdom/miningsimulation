"""Assemble an in-memory module worker from the built fork-race assets."""

import base64
from pathlib import Path


def _base64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def _module_url(source: str) -> str:
    return "data:text/javascript;base64," + _base64(source.encode("utf-8"))


def _replace_import(path: Path, declaration: str, replacement: str) -> str:
    source = path.read_text(encoding="utf-8")
    if source.count(declaration) != 1:
        raise ValueError(f"Expected one {declaration!r} in {path.name}")
    return source.replace(declaration, replacement)


def make_offline_worker(site: Path) -> str:
    engine = _module_url((site / "fork-race-engine.mjs").read_text(encoding="utf-8"))
    runner = _replace_import(
        site / "wasm-runner.mjs",
        'import createModule from "./fork-race-engine.mjs";',
        f'import createModule from "{engine}";',
    )
    wasm = _base64((site / "fork-race-engine.wasm").read_bytes())
    return _replace_import(
        site / "fork-race-worker.mjs",
        'import { createForkRaceRunner } from "./wasm-runner.mjs";',
        f'''import {{ createForkRaceRunner as createRunner }} from "{_module_url(runner)}";
function createForkRaceRunner() {{
    const wasmBinary = Uint8Array.from(atob("{wasm}"), c => c.charCodeAt(0));
    return createRunner({{wasmBinary}});
}}''',
    )
