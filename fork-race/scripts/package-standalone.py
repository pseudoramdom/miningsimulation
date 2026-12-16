#!/usr/bin/env python3
"""Package the fork-race experiment as one HTML file that runs offline."""

import argparse
from base64 import b64encode
from html import escape
from html.parser import HTMLParser
from pathlib import Path
import re
import tempfile

from offline_worker import make_offline_worker


ROOT = Path(__file__).resolve().parent.parent


class PageAssets(HTMLParser):
    def __init__(self):
        super().__init__()
        self.styles = []
        self.scripts = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "link" and attrs.get("rel") == "stylesheet":
            self.styles.append((self.get_starttag_text(), attrs["href"]))
        elif tag == "script" and "src" in attrs:
            self.scripts.append((self.get_starttag_text(), attrs["src"]))


def inline_stylesheet(path):
    css = path.read_text(encoding="utf-8")

    def embed_font(match):
        font = path.parent / match.group(1)
        data = b64encode(font.read_bytes()).decode("ascii")
        return f'url("data:font/woff2;base64,{data}")'

    return re.sub(r"""url\(\s*["']?([^"'()\s]+\.woff2)["']?\s*\)""", embed_font, css)


def standalone_page(site):
    html = (site / "index.html").read_text(encoding="utf-8")
    head, body = html.split("</head>", 1)
    assets = PageAssets()
    assets.feed(head)
    assets.close()
    for tag, href in assets.styles:
        css = inline_stylesheet(site / href)
        head = head.replace(tag, f"<style>\n{css}</style>", 1)

    worker = b64encode(make_offline_worker(site).encode("utf-8")).decode("ascii")
    scripts = [f'<script type="application/octet-stream" id="frEmbeddedWorker">{worker}</script>']
    for tag, src in assets.scripts:
        head = re.sub(re.escape(tag) + r"\s*</script>", "", head, count=1)
        js = (site / src).read_text(encoding="utf-8")
        # An HTML parser treats these tokens specially even inside JS strings.
        if re.search(r"</script|<!--", js, re.IGNORECASE):
            data = b64encode(js.encode("utf-8")).decode("ascii")
            scripts.append(f'<script src="data:text/javascript;base64,{data}"></script>')
        else:
            scripts.append(f"<script>\n{js}\n</script>")

    licenses = [(site / "LICENSE.txt").read_text(encoding="utf-8")]
    for name in ("Instrument-Sans-LICENSE.txt", "Newsreader-LICENSE.txt", "JetBrains-Mono-LICENSE.txt"):
        license_text = (site / "fonts" / name).read_text(encoding="utf-8")
        licenses.append(f"{name}\n{license_text}")
    notices = escape("\n".join(licenses))
    body, end = body.rsplit("</body>", 1)
    return (head + '<link rel="icon" href="data:,">\n</head>' + body
            + f'<pre hidden id="frLicenses">{notices}</pre>\n'
            + "\n".join(scripts) + "\n</body>" + end)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--site", type=Path, default=ROOT / "dist")
    parser.add_argument("--output", type=Path, default=ROOT / "standalone/index.html")
    args = parser.parse_args()
    if args.output.resolve() == (args.site / "index.html").resolve():
        parser.error("Choose an output file separate from the hosted index.html.")

    try:
        document = standalone_page(args.site)
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.TemporaryDirectory(dir=args.output.parent) as staging:
            staged = Path(staging) / "index.html"
            staged.write_text(document, encoding="utf-8")
            staged.replace(args.output)
    except (OSError, ValueError) as error:
        parser.exit(1, f"{parser.prog}: {error}\n")


if __name__ == "__main__":
    main()
