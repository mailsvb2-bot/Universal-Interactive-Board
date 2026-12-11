#!/usr/bin/env python3
"""Canonical gate runner used identically by CI and isolated development."""
import argparse
import pathlib
import shutil
import subprocess
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
GATES = {
    "native": [
        ["rustup", "show"],
        ["rustc", "--version"],
        ["cargo", "fmt", "--all", "--", "--check"],
        ["cargo", "clippy", "--locked", "--workspace", "--all-targets", "--", "-D", "warnings"],
        ["cargo", "test", "--locked", "--workspace"],
    ],
    "wasm": [
        ["rustup", "show"],
        ["cargo", "clippy", "--locked", "-p", "uib-web", "--target", "wasm32-unknown-unknown", "--", "-D", "warnings"],
        ["sh", "apps/web/build.sh"],
        [sys.executable, "tools/package_htr_runtime.py"],
        ["node", "--test", "apps/web/wasm.test.mjs", "apps/web/network.test.mjs", "apps/web/handwriting-model.test.mjs"],
    ],
    "stand": [
        ["npm", "ci", "--prefix", "apps/web"],
        ["cargo", "build", "--locked", "-p", "uib-browser-host"],
        ["node", "apps/web/stand.test.mjs"],
    ],
    "browser-setup": [
        [sys.executable, "-m", "pip", "install", "playwright==1.56.0"],
        [sys.executable, "-m", "playwright", "install", "--with-deps", "chromium"],
    ],
    "browser": [
        [sys.executable, "apps/web/browser_acceptance.py"],
    ],
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gate", choices=(*GATES, "all"))
    parser.add_argument("--list", action="store_true", help="Inspect commands without executing")
    args = parser.parse_args()
    gates = list(GATES) if args.gate == "all" else [args.gate]
    for gate in gates:
        for command in GATES[gate]:
            print("+", subprocess.list2cmdline(command), flush=True)
            if args.list:
                continue
            executable = shutil.which(command[0])
            if not executable:
                parser.exit(1, "Missing executable: " + command[0] + "\n")
            subprocess.run(
                [executable, *command[1:]], cwd=ROOT, check=True,
                timeout=480 if gate == "browser" else None,
            )
    if not args.list:
        print("PREFLIGHT PASS: " + ", ".join(gates), flush=True)


if __name__ == "__main__":
    main()
