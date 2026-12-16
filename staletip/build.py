"""Assemble the overview and browser simulator."""

from pathlib import Path
import shutil
from string import Template


ROOT = Path(__file__).resolve().parent
SIM = ROOT.parent / "fork-race" / "dist"
OUT = ROOT / "dist"


def element(page, opening, closing):
    start = page.index(opening)
    end = page.index(closing, start) + len(closing)
    return page[start:end]


def history_plot():
    # Count reports in [height, height + 10,000) from the bitcoin-data snapshot linked in the caption.
    counts = [
        132, 97, 123, 113, 74, 105, 124, 120, 101, 86, 59, 72, 62, 76, 91,
        82, 76, 89, 99, 59, 22, 29, 25, 29, 38, 30, 26, 41, 21, 32,
        27, 14, 7, 10, 10, 8, 6, 10, 9, 12, 3, 16, 4, 10, 12,
        26, 14, 17, 9, 8, 7, 10, 5, 7, 3, 3, 4, 7, 24, 7,
        7, 11, 12, 6, 9, 9, 9, 8, 7, 6, 11, 7, 15, 8, 10,
    ]
    svg = ['<svg viewBox="0 -8 650 280" role="img" aria-label="Observed stale reports fell from about 12 per thousand around height 200,000 to about one near 900,000. The May 2023 interval contains 2.4 per thousand.">']
    for tick in (0, 5, 10, 15):
        y = 218 - 10 * tick
        svg.append(f'<path d="M37 {y}h600"/><text x="25" y="{y + 5}" text-anchor="end">{tick}</text>')
    for index, count in enumerate(counts):
        height = 200000 + index * 10000
        svg.append(f'<rect x="{38 + 8 * index}" y="{218 - count}" width="6" height="{count}">'
                   f'<title>{height:,}–{height+9999:,} · {count / 10:g} per 1,000</title></rect>')
    for index in (0, 20, 40, 60):
        svg.append(f'<text x="{37 + index * 8}" y="254" text-anchor="middle">{200 + 10 * index}k</text>')
    for index, date, label in ((6, "2013", "Relay Network"), (22, "2016", "FIBRE + BIP 152"), (58, "2023", "Slow relay")):
        x = 41 + 8 * index
        svg.append(f'<g class="event"><path d="M{x} 50V{218 - counts[index]}"/>'
                   f'<text x="{x}" y="14">{date}</text><text x="{x}" y="42">{label}</text></g>')
    svg.append('</svg>')
    return "".join(svg)


def build():
    study = (SIM / "index.html").read_text()
    header = (ROOT / "fork-header.html").read_text().strip()
    home = Template((ROOT / "index.html").read_text()).substitute(
        history_plot=history_plot(),
        theme_init=element(study, "<script>", "</script>"),
        wordmark=element(header, '<a class="wordmark"', "</a>"),
        theme_toggle=element(study, '<button class="theme-toggle"', "</button>"),
    )
    study = study.replace(element(study, "<title>", "</title>"), "<title>Fork Race · pseudoramdom</title>", 1)
    study = study.replace(element(study, '<a class="site-title"', "</a>"), header, 1)
    study = study.replace("</head>", '  <link rel="stylesheet" href="../brand.css">\n'
                                     '  <link rel="icon" href="../favicon.svg">\n</head>', 1)

    if OUT.exists():
        shutil.rmtree(OUT)
    shutil.copytree(SIM, OUT / "fork-race")
    (OUT / "fork-race" / "index.html").write_text(study)
    (OUT / "index.html").write_text(home)
    for name in ("brand.css", "home.css", "home.mjs", "propagation.mjs", "propagation-sample.json", "favicon.svg"):
        shutil.copyfile(ROOT / name, OUT / name)


if __name__ == "__main__":
    build()
