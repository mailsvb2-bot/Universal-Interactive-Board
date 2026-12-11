"""Compare real labelled-ink reports without mixing incompatible language cohorts."""
import argparse
import json
import pathlib


def compare(reports, russian_only=False):
    expected={"ppocr","cyrillic","trocr"} if russian_only else {"onlinehtr","ppocr","cyrillic","trocr"}
    if {r["model"] for r in reports}!=expected or len(reports)!=len(expected):
        raise ValueError("Exactly one report per selected model is required")
    cohorts={}
    for r in reports:
        language="en" if r["model"]=="onlinehtr" else "ru"
        records={v["id"]:(v["writer"],v["reference"],v.get("category","unspecified")) for v in r["records"]}
        if not records or len(records)!=len(r["records"]) or not r["metrics"]:
            raise ValueError("Missing or duplicate real samples")
        if language in cohorts and cohorts[language]["samples"]!=records:
            raise ValueError("Models must use identical language cohort")
        cohort=cohorts.setdefault(language,{"samples":records,"models":[]})
        cohort["models"].append({k:r[k] for k in ("model","provenance","metrics","install_ms","failures","evaluation_scope","by_category")})
    return {language:{"sample_count":len(cohort["samples"]),"models":sorted(cohort["models"],key=lambda r:(r["metrics"]["cer"],r["metrics"]["wer"]))} for language,cohort in cohorts.items()}


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reports",nargs="+",type=pathlib.Path)
    parser.add_argument("--russian-only",action="store_true")
    args=parser.parse_args()
    print(json.dumps(compare([json.loads(p.read_text(encoding="utf-8")) for p in args.reports],args.russian_only),ensure_ascii=False,indent=2))
