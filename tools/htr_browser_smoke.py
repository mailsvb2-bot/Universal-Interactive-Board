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
    pack=parser.parse_args().pack.resolve()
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
            result=page.evaluate("""async () => {
                const {ModelPacks, MODEL_SPECS}=await import("./handwriting-pack.js");
                const {HandwritingProviders}=await import("./handwriting-model.js");
                const packs=new ModelPacks(()=>import("./htr-runtime.js"));
                const id=await packs.install(Array.from(document.querySelector("#pack").files));
                const models=new HandwritingProviders([{id,label:id,ready:()=>packs.ready(id),recognize:(s,a)=>packs.recognize(id,s,a)}],id);
                try {
                    const candidates=await models.run(recognize=>recognize([[{x:0,y:0},{x:8,y:16},{x:16,y:0}]],MODEL_SPECS[id].alphabet));
                    return {id,candidates};
                } finally {await packs.release();}
            }""")
            assert result["id"]==manifest["id"] and isinstance(result["candidates"],list)
            print(json.dumps({"model":result["id"],"browser_smoke_seconds":time.monotonic()-started,"candidate_count":len(result["candidates"]),"accuracy":None}))
            browser.close()
    finally:
        server.shutdown()
        page_file.unlink(missing_ok=True)


if __name__=="__main__":
    main()
