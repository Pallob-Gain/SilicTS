#!/usr/bin/env python3
"""SilicTS native text/layout benchmark. Project license not selected.

Requires firmware built with --profile and an explicitly selected serial port.
Measures an isolated native scene with a discard sink, excluding SPI transfers.
"""
import argparse
import json
from pathlib import Path
import re
import statistics
import time

import serial


def command(port, text, accept, timeout=30):
    port.write((text + "\n").encode())
    deadline = time.monotonic() + timeout
    lines = []
    length = 0
    while time.monotonic() < deadline:
        line = port.readline().decode("utf-8", "replace").strip()
        if not line:
            continue
        lines.append(line)
        length += len(line)
        if length > 2 * 1024 * 1024:
            raise RuntimeError("Device response exceeds 2 MiB")
        if any(text in line for text in ("console.error:", "Guru Meditation", "task_wdt:")):
            raise RuntimeError(line)
        if accept(line):
            return line, lines
    raise TimeoutError(f"No response to {text}: {lines[-5:]}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--samples", type=int, default=7)
    parser.add_argument("--iterations", type=int, default=3)
    args = parser.parse_args()
    if not 1 <= args.samples <= 100 or not 1 <= args.iterations <= 100:
        parser.error("samples and iterations must be within 1..100")
    report = {"format": "silicts-text-benchmark-v1", "port": args.port, "completed": False,
              "iterations": args.iterations, "samples": [], "log": [],
              "note": "Native text/layout/raster work; excludes SPI and physical input latency."}
    with serial.Serial(args.port, 115200, timeout=0.1, write_timeout=5) as port:
        time.sleep(1)
        port.reset_input_buffer()
        for sample in range(args.samples + 1):
            line, logs = command(port, f"text-benchmark {args.iterations}", lambda line: "flushed_bytes=" in line)
            report["log"].extend(logs)
            values = {key: int(value) for key, value in re.findall(r"(iterations|cold_us|redraw_us|update_us|flushed_bytes)=(\d+)", line)}
            if len(values) != 5 or values["iterations"] != args.iterations or not values["flushed_bytes"]:
                raise RuntimeError(f"Invalid text benchmark response: {line}")
            if sample:
                report["samples"].append(values)
            time.sleep(0.2)
        report["medians"] = {key: statistics.median(row[key] for row in report["samples"])
                             for key in ("cold_us", "redraw_us", "update_us", "flushed_bytes")}
        # Retain measurements if a subsequent reset/lifetime check fails.
        Path(args.output).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        line, logs = command(port, "profile", lambda line: "max_managed_depth=" in line)
        report["log"].extend(logs)
        line, logs = command(port, "reset\nsnapshot", lambda line: line.startswith("{"))
        report["snapshot"] = json.loads(line)
        if report["snapshot"].get("faulted"):
            raise RuntimeError(report["snapshot"].get("failure"))
    report["completed"] = True
    Path(args.output).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({key: value for key, value in report.items() if key not in ("log", "snapshot", "samples")}, indent=2))


if __name__ == "__main__":
    main()
