"""Evaluate independent, labelled handwriting predictions (JSONL).
No downloads, training, or synthetic accuracy claims. One record per sample:
{"id":"...", "writer":"...", "reference":"...", "prediction":"...", "latency_ms":12}
"""
import argparse
import json
import math
import statistics
import unicodedata


def edit_distance(a, b):
    row = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        next_row = [i]
        for j, y in enumerate(b, 1):
            next_row.append(min(row[j] + 1, next_row[-1] + 1, row[j - 1] + (x != y)))
        row = next_row
    return row[-1]


def evaluate(records, excluded_writers=()):
    chars = words = char_errors = word_errors = exact = 0
    latency = []
    ids = set()
    writers = set()
    count = 0
    for row in records:
        identifier, writer = row["id"], row["writer"]
        if not identifier or identifier in ids or not writer or writer in excluded_writers:
            raise ValueError("Duplicate sample or training/evaluation writer overlap")
        ids.add(identifier)
        writers.add(writer)
        ref = unicodedata.normalize("NFC", row["reference"])
        pred = unicodedata.normalize("NFC", row["prediction"])
        if not ref.strip() or max(len(ref), len(pred)) > 8192:
            raise ValueError("Invalid reference or prediction length")
        chars += len(ref)
        words += len(ref.split())
        char_errors += edit_distance(ref, pred)
        word_errors += edit_distance(ref.split(), pred.split())
        exact += ref == pred
        count += 1
        if "latency_ms" in row:
            value = float(row["latency_ms"])
            if not math.isfinite(value) or value < 0:
                raise ValueError("Invalid latency")
            latency.append(value)
    if not count:
        raise ValueError("No real evaluation records supplied")
    return {"samples": count, "writers": len(writers), "cer": char_errors / chars,
            "wer": word_errors / words, "exact_match": exact / count,
            "latency_median_ms": statistics.median(latency) if latency else None,
            "latency_p95_ms": sorted(latency)[math.ceil(len(latency) * .95)-1] if latency else None}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("predictions")
    parser.add_argument("--training-writers", required=True, help="JSON array of training writer identifiers")
    args = parser.parse_args()
    with open(args.training_writers, encoding="utf-8") as file:
        excluded = set(json.load(file))
    with open(args.predictions, encoding="utf-8") as file:
        result = evaluate((json.loads(line) for line in file if line.strip()), excluded)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
