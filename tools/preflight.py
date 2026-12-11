#!/usr/bin/env python3
"""Run the actual CI command list locally, without modifying source files."""
import argparse
import pathlib
import re
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github" / "workflows" / "ci.yml"


def commands(job):
    source = WORKFLOW.read_text(encoding="utf-8")
    match = re.search(r"^  " + re.escape(job) + r":\n(.*?)(?=^  [\w-]+:\n|\Z)", source, re.M | re.S)
    if not match:
        raise RuntimeError("Missing CI job: " + job)
    runs = re.findall(r"^      - run: (.+)$", match.group(1), re.M)
    if not runs or any("${{" in line for line in runs):
        raise RuntimeError("Unsupported or empty CI command inventory")
    return runs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gate", choices=("native", "wasm", "all"))
    parser.add_argument("--list", action="store_true", help="Print exact commands without running them")
    args = parser.parse_args()
    jobs = {"native": ["rust"], "wasm": ["wasm"], "all": ["rust", "wasm"]}[args.gate]
    for job in jobs:
        for command in commands(job):
            print("+ " + command, flush=True)
            if not args.list:
                subprocess.run(command, cwd=ROOT, shell=True, check=True)
    if not args.list:
        print("PREFLIGHT PASS: " + args.gate, flush=True)


if __name__ == "__main__":
    main()
