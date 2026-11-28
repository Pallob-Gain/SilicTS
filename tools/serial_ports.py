#!/usr/bin/env python3
"""uVM native COM diagnostics/setup plan. Project license not yet selected."""

import argparse
import json
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "platforms" / "desktop"))

from windows_serial import (  # noqa: E402
    SerialSetupError,
    create_com0com_pair,
    pair_setup_plan,
    windows_serial_diagnostics,
)


def main(arguments=None):
    parser = argparse.ArgumentParser(description="Inspect native Windows serial ports without opening them. Only create-pair changes devices.")
    commands = parser.add_subparsers(dest="command")
    commands.add_parser("doctor", help="Read-only inventory of ports, proven pairs, providers, and pyserial")
    plan = commands.add_parser("plan", help="Print a setup plan; do not execute it")
    create = commands.add_parser("create-pair", help="Explicitly create a persistent pair using already-installed com0com (Administrator required)")
    for subcommand in (plan, create):
        subcommand.add_argument("--simulator", default="COM11" if subcommand is plan else None, required=subcommand is create)
        subcommand.add_argument("--monitor", default="COM12" if subcommand is plan else None, required=subcommand is create)
    options = parser.parse_args(arguments)
    try:
        if options.command == "create-pair":
            result = {"created": create_com0com_pair(options.simulator, options.monitor)}
        elif options.command == "plan":
            result = pair_setup_plan(options.simulator, options.monitor)
        else:
            result = windows_serial_diagnostics()
        print(json.dumps(result, indent=2))
        return 0
    except SerialSetupError as error:
        print(json.dumps({"error": str(error)}), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
