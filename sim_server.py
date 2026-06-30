#!/usr/bin/env python3
import json
import os
import shlex
import shutil
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse


ROOT = Path(__file__).resolve().parent
HTML_PATH = ROOT / "web" / "index.html"
BINARY_PATH = ROOT / "simulation"
SOURCE_PATHS = [ROOT / "main.cpp", ROOT / "simulation.h", ROOT / "xoroshiro128++.h"]


class RequestError(Exception):
    pass


def parse_int(value, name, minimum, maximum):
    if isinstance(value, bool) or not isinstance(value, int):
        raise RequestError(f"{name} must be an integer")
    if value < minimum or value > maximum:
        raise RequestError(f"{name} must be between {minimum} and {maximum}")
    return value


def parse_int_list(payload, key, minimum, maximum, max_count):
    value = payload.get(key)
    if not isinstance(value, list) or not value:
        raise RequestError(f"{key} must be a non-empty array")
    if len(value) > max_count:
        raise RequestError(f"{key} cannot contain more than {max_count} values")
    return [parse_int(item, key, minimum, maximum) for item in value]


def validate_payload(payload):
    if not isinstance(payload, dict):
        raise RequestError("Request body must be a JSON object")

    miners = parse_int_list(payload, "miners", 1, 100, 32)
    if sum(miners) != 100:
        raise RequestError("miner hashrates must sum to 100")

    propagations = parse_int_list(payload, "propagations", 0, 3_600_000, 128)
    runs = parse_int(payload.get("runs", 512), "runs", 1, 100_000)
    duration_days = parse_int(payload.get("durationDays", 365), "durationDays", 1, 3650)
    selfish_top = payload.get("selfishTop", True)
    if not isinstance(selfish_top, bool):
        raise RequestError("selfishTop must be a boolean")

    top_miner = None
    if selfish_top:
        top_miner = max(range(len(miners)), key=lambda index: miners[index])

    return {
        "miners": miners,
        "propagations": propagations,
        "runs": runs,
        "duration_days": duration_days,
        "selfish_miner": top_miner,
    }


def find_compiler():
    preferred = os.environ.get("CXX")
    candidates = [preferred] if preferred else []
    candidates.extend(["clang++", "clang++-19", "g++"])
    for candidate in candidates:
        if candidate and shutil.which(candidate):
            return candidate
    raise RequestError("No C++ compiler found. Install clang++ or set CXX.")


def ensure_binary():
    latest_source_mtime = max(path.stat().st_mtime for path in SOURCE_PATHS)
    if BINARY_PATH.exists() and BINARY_PATH.stat().st_mtime >= latest_source_mtime:
        return

    compiler = find_compiler()
    command = [compiler, "-O3", "-std=c++20", "main.cpp", "-o", "simulation"]
    result = subprocess.run(command, cwd=ROOT, text=True, capture_output=True, timeout=120)
    if result.returncode != 0:
        details = (result.stderr or result.stdout).strip()
        raise RequestError(f"Failed to build simulation: {details}")


def run_simulation(config):
    ensure_binary()

    miners = ",".join(str(value) for value in config["miners"])
    propagations = ",".join(str(value) for value in config["propagations"])
    selfish_miner = "none" if config["selfish_miner"] is None else str(config["selfish_miner"])

    display_command = [
        "./simulation",
        "--json",
        "--runs",
        str(config["runs"]),
        "--duration-days",
        str(config["duration_days"]),
        "--miners",
        miners,
        "--selfish-miner",
        selfish_miner,
        "--propagation-ms",
        propagations,
    ]
    command = [str(BINARY_PATH), *display_command[1:]]

    started = time.monotonic()
    result = subprocess.run(command, cwd=ROOT, text=True, capture_output=True, timeout=600)
    elapsed_ms = round((time.monotonic() - started) * 1000)
    if result.returncode != 0:
        details = (result.stderr or result.stdout).strip()
        raise RequestError(f"Simulation failed: {details}")

    try:
        data = json.loads(result.stdout)
    except json.JSONDecodeError as exc:
        raise RequestError(f"Simulation returned invalid JSON: {exc}") from exc

    data["command"] = " ".join(shlex.quote(part) for part in display_command)
    data["elapsed_ms"] = elapsed_ms
    data["selfish_top_index"] = config["selfish_miner"]
    return data


class Handler(BaseHTTPRequestHandler):
    server_version = "MiningSimulationUI/1.0"

    def send_json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urlparse(self.path).path
        if path not in {"/", "/index.html"}:
            self.send_error(404)
            return

        body = HTML_PATH.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if urlparse(self.path).path != "/api/run":
            self.send_error(404)
            return

        try:
            length = parse_int(int(self.headers.get("Content-Length", "0")), "Content-Length", 1, 1_000_000)
            payload = json.loads(self.rfile.read(length))
            config = validate_payload(payload)
            self.send_json(200, run_simulation(config))
        except (json.JSONDecodeError, ValueError, RequestError, subprocess.TimeoutExpired) as exc:
            self.send_json(400, {"error": str(exc)})

    def log_message(self, format, *args):
        sys.stderr.write("%s - %s\n" % (self.log_date_time_string(), format % args))


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8765
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    print(f"Serving mining simulation UI at http://127.0.0.1:{port}")
    server.serve_forever()


if __name__ == "__main__":
    main()
