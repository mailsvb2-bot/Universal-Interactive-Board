"""Package pinned local HTR runtime; build environment only."""
import hashlib
import json
import pathlib
import shutil
import subprocess
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
OUT = ROOT / "dist/web"
VERSIONS = {"onnxruntime-web": "1.22.0", "@huggingface/tokenizers": "0.2.0", "esbuild": "0.25.12"}


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="uib-htr-") as directory:
        work = pathlib.Path(directory)
        (work / "package.json").write_text(json.dumps({"private": True, "dependencies": VERSIONS}))
        subprocess.run(["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund"], cwd=work, check=True, timeout=300)
        shutil.copyfile(ROOT / "tools/htr-runtime.entry.mjs", work / "entry.mjs")
        subprocess.run([str(work / "node_modules/.bin/esbuild"), "entry.mjs", "--bundle", "--minify", "--format=esm", "--platform=browser", "--target=es2022", "--outfile="+str(OUT/"htr-runtime.js")], cwd=work, check=True, timeout=120)
        names = ["ort-wasm-simd-threaded.mjs", "ort-wasm-simd-threaded.wasm"]
        for name in names:
            shutil.copyfile(work/"node_modules/onnxruntime-web/dist"/name, OUT/name)
        provenance = OUT/"htr-provenance"
        provenance.mkdir(exist_ok=True)
        shutil.copyfile(work/"package-lock.json", provenance/"package-lock.json")
        for package in VERSIONS:
            for file in (work/"node_modules"/package).iterdir():
                if file.is_file() and file.name.upper().startswith(("LICENSE", "NOTICE", "THIRD")):
                    shutil.copyfile(file, provenance/(package.replace("/", "-")+"-"+file.name))
        names.append("htr-runtime.js")
        (provenance/"sha256.json").write_text(json.dumps({name: hashlib.sha256((OUT/name).read_bytes()).hexdigest() for name in names}, indent=2))


if __name__ == "__main__":
    main()
