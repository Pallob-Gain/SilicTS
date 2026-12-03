#!/usr/bin/env python3
"""SilicTS explicit hardware display benchmark. Project license not selected.

Requires pyserial (available in the firmware toolchain's Python environment).
Only opens the explicitly named port. Build firmware with --profile first.
"""
import argparse
import json
from pathlib import Path
import re
import statistics
import time

import serial


def command(port, text, accept, timeout=15):
    port.write((text + "\n").encode())
    deadline = time.monotonic() + timeout
    received = []
    size = 0
    while time.monotonic() < deadline:
        line = port.readline().decode("utf-8", "replace").strip()
        if not line:
            continue
        received.append(line)
        size += len(line)
        if size > 2 * 1024 * 1024:
            raise RuntimeError("Device response exceeds 2 MiB")
        if "console.error:" in line or "Guru Meditation" in line:
            raise RuntimeError(line)
        if accept(line):
            return line, received
    raise TimeoutError(f"No expected reply to {text}: {received[-5:]}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--samples", type=int, default=9)
    parser.add_argument("--iterations", type=int, default=100)
    args = parser.parse_args()
    if not 1 <= args.samples <= 100 or not 1 <= args.iterations <= 500:
        parser.error("samples must be 1..100; iterations must be 1..500")
    report = {"format": "silicts-display-benchmark-v1", "port": args.port,
              "iterations": args.iterations, "samples": [], "log": [],
              "note": "Native transfers including DMA completion; not physical touch-to-photon latency."}
    with serial.Serial(args.port, 115200, timeout=0.1, write_timeout=5) as port:
        time.sleep(1)
        port.reset_input_buffer()
        line, log = command(port, "profile", lambda line: "Function timing disabled" in line or "max_managed_depth=" in line)
        report["log"].extend(log)
        if "Function timing disabled" in line:
            raise RuntimeError("Display benchmark requires firmware built with --profile")
        for sample in range(args.samples + 1):
            line, log = command(port, f"display-benchmark {args.iterations}", lambda line: "elapsed_us=" in line)
            report["log"].extend(log)
            values = {key: int(value) for key, value in re.findall(r"(iterations|pixels|elapsed_us)=(\d+)", line)}
            if set(values) != {"iterations", "pixels", "elapsed_us"} or values["elapsed_us"] <= 0:
                raise RuntimeError(f"Invalid benchmark reply: {line}")
            if sample:
                report["samples"].append(values)
            time.sleep(0.1)
        port.write(b"reset\nsnapshot\n")
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            line = port.readline().decode("utf-8", "replace").strip()
            if line.startswith("{"):
                report["snapshot"] = json.loads(line)
                break
        else:
            raise TimeoutError("No snapshot after restoring the UI")
    report["median_elapsed_us"] = statistics.median(item["elapsed_us"] for item in report["samples"])
    report["median_pixels_per_second"] = statistics.median(item["pixels"] * 1_000_000 / item["elapsed_us"] for item in report["samples"])
    Path(args.output).write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({key: value for key, value in report.items() if key not in ("log", "snapshot", "samples")}, indent=2))


if __name__ == "__main__":
    main()
