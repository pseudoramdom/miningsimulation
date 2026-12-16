"""Include the published CLI outputs without requiring a network request."""

import json
from pathlib import Path
import sys

from study_data import study_data


ROOT = Path(__file__).resolve().parents[1]
STUDY = ROOT / "experiments" / "baseline"
target = Path(sys.argv[1])
config = json.loads((STUDY / "config.json").read_text())
runs = {key: json.loads((STUDY / f"{key}.json").read_text()) for key in config["scenarios"]}
for name, result in runs.items():
    if (result["model_version"] != config["model_version"]
            or int(result["seed"]) != config["options"]["seed"]
            or result["trials"] != config["options"]["runs"]):
        raise SystemExit(f"{name}.json does not match the study")
payload = dict(study_commit="6ed0eca6b2ec05fa8972d6e2cfdfa0cf2c31855a", config=config, runs=runs,
               estimates=study_data(),
               replays=json.loads((ROOT / "experiments/relay-incentives/results/replays.json").read_text()))
data = json.dumps(payload, separators=(",", ":"), allow_nan=False).replace("<", "\\u003c")
source = (ROOT / "web/index.html").read_text()
target.write_text(source.replace("<!-- published study -->", f'<script type="application/json" id="studyData">{data}</script>'))
