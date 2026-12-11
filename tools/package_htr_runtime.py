"""Package pinned local HTR runtime; build environment only."""
import base64
import hashlib
import json
import pathlib
import shutil
import subprocess
import tempfile
import urllib.request

ROOT = pathlib.Path(__file__).resolve().parents[1]
OUT = ROOT / "dist/web"
VERSIONS = {"onnxruntime-web": "1.22.0", "@huggingface/tokenizers": "0.2.0", "esbuild": "0.25.12"}


MNIST_URL = "https://huggingface.co/onnxmodelzoo/mnist-8/resolve/a19f9a8c2333de1df9b03f10f5739f468b699a1a/mnist-8.onnx"
MNIST_SHA = "2f06e72de813a8635c9bc0397ac447a601bdbfa7df4bebc278723b958831c9bf"


def bundle_digit_model():
    with urllib.request.urlopen(MNIST_URL, timeout=60) as response:
        weights = response.read(65537)
    if not weights or len(weights) > 65536 or hashlib.sha256(weights).hexdigest() != MNIST_SHA:
        raise ValueError("MNIST weights failed pinned SHA256 verification")
    path = OUT / "handwriting-pack.js"
    source = (ROOT / "apps/web/handwriting-pack.js").read_text(encoding="utf-8")
    marker = 'const BUILTIN_DIGIT_WEIGHTS="";'
    if source.count(marker) != 1:
        raise ValueError("Missing canonical digit model marker")
    path.write_text(source.replace(marker, 'const BUILTIN_DIGIT_WEIGHTS="' + base64.b64encode(weights).decode("ascii") + '";'), encoding="utf-8")
    (OUT / "htr-provenance" / "mnist.json").write_text(json.dumps({"url": MNIST_URL, "sha256": MNIST_SHA, "license": "Apache-2.0"}), encoding="utf-8")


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
        bundle_digit_model()
        names.extend(["htr-runtime.js", "handwriting-pack.js"])
        (provenance/"sha256.json").write_text(json.dumps({name: hashlib.sha256((OUT/name).read_bytes()).hexdigest() for name in names}, indent=2))


if __name__ == "__main__":
    main()
