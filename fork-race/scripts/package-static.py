#!/usr/bin/env python3
"""Bundle the offline index.html and its Docker Compose deployment."""

import argparse
import io
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile


ROOT = Path(__file__).resolve().parent.parent


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    inputs = parser.add_mutually_exclusive_group()
    inputs.add_argument("--html", type=Path,
                        help="Standalone HTML to copy verbatim (default: standalone/index.html, built from dist/ if missing)")
    inputs.add_argument("--site", type=Path,
                        help="Build the archive's standalone HTML from this split-file build directory")
    parser.add_argument("--output", type=Path, default=ROOT / "fork-race-vps.tar.gz")
    args = parser.parse_args()
    html = args.html or ROOT / "standalone/index.html"
    site = args.site or ROOT / "dist"
    if html.resolve() == args.output.resolve():
        parser.error("Choose an archive path different from the HTML file.")
    if not args.html and site.resolve() in args.output.resolve().parents:
        parser.error("Choose an archive path outside the site directory.")
    if args.html and not html.is_file():
        parser.error(f"Missing standalone HTML: {html}")

    args.output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=args.output.parent) as staging:
        if args.site:
            html = Path(staging) / "index.html"
        if args.site or not html.exists():
            pack = ROOT / "scripts/package-standalone.py"
            result = subprocess.run([sys.executable, pack, "--site", site, "--output", html])
            if result.returncode:
                parser.exit(1)

        archive = Path(staging) / "fork-race-vps.tar.gz"
        with tarfile.open(archive, "w:gz", format=tarfile.PAX_FORMAT) as bundle:
            for name in ("Dockerfile", "Dockerfile.dockerignore", "compose.yaml", "docker/fork-race.conf"):
                bundle.add(ROOT / name, arcname=f"fork-race/{name}")
            with html.open("rb") as page:
                info = bundle.gettarinfo(arcname="fork-race/standalone/index.html", fileobj=page)
                bundle.addfile(info, page)
            source = b"FORK_RACE_SITE_SOURCE=prebuilt\n"
            env = tarfile.TarInfo("fork-race/.env")
            env.size = len(source)
            bundle.addfile(env, io.BytesIO(source))
        archive.replace(args.output)


if __name__ == "__main__":
    main()
