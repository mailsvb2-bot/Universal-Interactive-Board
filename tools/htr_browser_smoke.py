"""Real-weight execution through the actual browser provider."""
import argparse
import functools
import http.server
import json
import pathlib
import threading
import time
from playwright.sync_api import sync_playwright

ROOT=pathlib.Path(__file__).resolve().parents[1]


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("pack",type=pathlib.Path)
    parser.add_argument("--corpus",type=pathlib.Path)
    parser.add_argument("--training-writers",type=pathlib.Path)
    parser.add_argument("--report",type=pathlib.Path)
    parser.add_argument("--exploratory",action="store_true",help="Training overlap is unknown; do not claim independent accuracy")
    args=parser.parse_args()
    pack=args.pack.resolve()
    samples=[]
    if args.corpus:
        if not args.report or (not args.training_writers and not args.exploratory):
            parser.error("Corpus requires report and training-writers or explicit exploratory mode")
        samples=[json.loads(line) for line in args.corpus.read_text(encoding="utf-8").splitlines() if line.strip()]
        from handwriting_metrics import evaluate
        excluded=set(json.loads(args.training_writers.read_text(encoding="utf-8"))) if args.training_writers else set()
        evaluate([{**s,"prediction":""} for s in samples],excluded)
        for sample in samples:
            if sample["alphabet"] not in (1,2) or not sample["strokes"]:
                raise ValueError("Invalid labelled ink sample")
            if sum(len(stroke) for stroke in sample["strokes"])>8192:
                raise ValueError("Ink sample exceeds model input budget")
    manifest=json.loads((pack/"uib-model.json").read_text())
    server=http.server.ThreadingHTTPServer(("127.0.0.1",0),functools.partial(http.server.SimpleHTTPRequestHandler,directory=ROOT/"dist/web"))
    threading.Thread(target=server.serve_forever,daemon=True).start()
    origin=f"http://127.0.0.1:{server.server_port}"
    page_file=ROOT/"dist/web/htr-smoke.html"
    page_file.write_text('<input id="pack" type="file" multiple>')
    try:
        with sync_playwright() as p:
            browser=p.chromium.launch()
            ctx=browser.new_context()
            ctx.route("**/*",lambda route:route.continue_() if route.request.url.startswith(origin+"/") else route.abort())
            page=ctx.new_page()
            page.goto(origin+"/htr-smoke.html")
            page.locator("#pack").set_input_files([str(v) for v in pack.iterdir() if v.is_file()])
            started=time.monotonic()
            result=page.evaluate("""async samples => {
                const {ModelPacks, MODEL_SPECS}=await import("./handwriting-pack.js");
                const {HandwritingProviders}=await import("./handwriting-model.js");
                const packs=new ModelPacks(()=>import("./htr-runtime.js"));
                const begin=performance.now();
                const id=await packs.install(Array.from(document.querySelector("#pack").files));
                const installMs=performance.now()-begin;
                const models=new HandwritingProviders([{id,label:id,ready:()=>packs.ready(id),recognize:(s,a)=>packs.recognize(id,s,a)}],id);
                try {
                    const candidates=await models.run(recognize=>recognize([[{x:0,y:0},{x:8,y:16},{x:16,y:0}]],MODEL_SPECS[id].alphabet));
                    const records=[];
                    for(const sample of samples){
                        if(sample.alphabet!==MODEL_SPECS[id].alphabet)continue;
                        const start=performance.now();
                        let prediction="",error=null,alternatives=[];
                        try{
                            const choices=await models.run(recognize=>recognize(sample.strokes,sample.alphabet));
                            prediction=choices[0]?.label??"";
                            alternatives=choices.map(c=>c.label);
                        }catch(e){error=String(e);}
                        records.push({id:sample.id,writer:sample.writer,reference:sample.reference,category:sample.category??"unspecified",prediction,alternatives,latency_ms:performance.now()-start,error});
                    }
                    return {id,candidates,records,installMs};
                } finally {await packs.release();}
            }""",samples)
            assert result["id"]==manifest["id"] and isinstance(result["candidates"],list)
            print(json.dumps({"model":result["id"],"browser_smoke_seconds":time.monotonic()-started,"candidate_count":len(result["candidates"]),"accuracy":None}))
            if args.report:
                from handwriting_metrics import evaluate
                records=result["records"]
                metrics=evaluate(records,excluded) if records else None
                groups={category:evaluate([r for r in records if r["category"]==category],excluded) for category in sorted({r["category"] for r in records})}
                top3=sum(r["reference"] in r["alternatives"] for r in records)/len(records) if records else None
                report={"top3_exact_match":top3,"evaluation_scope":"exploratory_unknown_training_overlap" if args.exploratory else "declared_training_writer_exclusion","by_category":groups,"model":manifest["id"],"provenance":manifest.get("provenance"),"files":manifest["files"],"install_ms":result["installMs"],"metrics":metrics,"failures":sum(bool(r["error"]) for r in records),"records":records}
                args.report.write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf-8")
                print(json.dumps({k:v for k,v in report.items() if k not in ("records","files")},ensure_ascii=False),flush=True)
            browser.close()
    finally:
        server.shutdown()
        page_file.unlink(missing_ok=True)


if __name__=="__main__":
    main()
