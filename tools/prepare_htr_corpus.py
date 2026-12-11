"""Bounded exploratory benchmark from Russian Handwritings Tracked (CC BY 4.0).
D. Yatsenko and K. Smirnov, DOI 10.17632/3h6h5d7xg2.1.
Only prompted letters, digits and pangram words; exclude names/signatures.
Source records drag positions and time gaps, not pen-up events.
"""
import argparse
import csv
import hashlib
import json
import pathlib
import re
import subprocess
import tempfile

REVISION="c6629026b1fdef51fd08e3d2fddffd82f97e60a5"
URL="https://github.com/Skvayzer/russian_handwritings_tracked.git"
WORDS={"cъешь":"съешь","съешь":"съешь","ещё":"ещё","этих":"этих","мягких":"мягких",
       "французских":"французских","булок":"булок","да":"да","выпей":"выпей","чаю":"чаю"}
LETTERS="АаБбВвГгДдЕеЁёЖжЗзИиЙйКкЛлМмНнОоПпРрСсТтУуФфХхЦцЧчШшЩщЪъЫыЬьЭэЮюЯя0123456789"


def read_numbers(path):
    if path.stat().st_size>128*1024:
        raise ValueError("Oversized track")
    with path.open(encoding="utf-8-sig",newline="") as stream:
        return [int(v) for row in csv.reader(stream) for v in row]


def parse_track(path):
    xy=read_numbers(path)
    times=read_numbers(path.with_name(path.name+"_times"))
    if not times or len(xy)!=2*len(times) or len(times)>8192 or any(t<0 for t in times):
        raise ValueError("Invalid recorded track: "+str(path))
    strokes=[]
    for i,dt in enumerate(times):
        # Pyglet y increases upward; the browser y increases downward.
        point={"x":xy[2*i],"y":-xy[2*i+1]}
        if not strokes or dt>=120:
            strokes.append([])
        strokes[-1].append(point)
    return strokes


def build(root,output):
    records=[]
    writers={}
    for folder in sorted(root.iterdir()):
        match=re.fullmatch(r"w_(\d+)_(\d+)",folder.name)
        if folder.is_dir() and match:
            writers.setdefault(int(match[1]),[]).append(folder)
    # First session per author, two words and two symbols, selected deterministically
    # before inference. Small initial run to measure latency of heavyweight models.
    for writer,sessions in sorted(writers.items()):
        folder=min(sessions,key=lambda p:int(p.name.rsplit("_",1)[1]))
        available=[]
        for path in folder.iterdir():
            if path.is_file() and len(path.name)==1 and path.name in LETTERS and path.with_name(path.name+"_times").is_file():
                available.append(("symbol",path,path.name))
        extra=folder/"extra"
        if extra.is_dir():
            for path in extra.iterdir():
                if path.is_file() and path.name in WORDS and path.with_name(path.name+"_times").is_file():
                    available.append(("word",path,WORDS[path.name]))
        for category in ("symbol","word"):
            subset=sorted((v for v in available if v[0]==category),key=lambda v:hashlib.sha256(f"{REVISION}/{folder.name}/{v[1].name}".encode()).hexdigest())[:2]
            for _,path,label in subset:
                identifier=path.relative_to(root).as_posix()
                records.append({"id":identifier,"writer":f"rht-{writer}","reference":label,"alphabet":2,"category":category,"strokes":parse_track(path)})
    if len({r["writer"] for r in records})<10 or {r["category"] for r in records}!={"symbol","word"}:
        raise ValueError("Insufficient source coverage")
    output.write_text("".join(json.dumps(r,ensure_ascii=False)+"\n" for r in records),encoding="utf-8")
    print(json.dumps({"revision":REVISION,"samples":len(records),"writers":len({r["writer"] for r in records}),"sha256":hashlib.sha256(output.read_bytes()).hexdigest(),"pen_up":"inferred from gaps >=120ms","training_overlap":"unknown"},ensure_ascii=False))


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output",type=pathlib.Path)
    args=parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="uib-corpus-") as directory:
        root=pathlib.Path(directory)
        subprocess.run(["git","init","-q",str(root)],check=True)
        subprocess.run(["git","-C",str(root),"fetch","--depth=1",URL,REVISION],check=True)
        subprocess.run(["git","-C",str(root),"checkout","--detach","FETCH_HEAD"],check=True)
        actual=subprocess.check_output(["git","-C",str(root),"rev-parse","HEAD"],text=True).strip()
        if actual!=REVISION:
            raise ValueError("Corpus revision mismatch")
        build(root,args.output)
