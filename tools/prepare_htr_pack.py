"""Download immutable original weights and validate actual ONNX signatures."""
import argparse
import hashlib
import json
import pathlib
import re
import shutil
import tempfile
import time
import huggingface_hub as hf
import numpy as np
import onnxruntime as ort
import yaml
from onnxruntime.quantization.matmul_nbits_quantizer import MatMulNBitsQuantizer, DefaultWeightOnlyQuantConfig
import onnx

SOURCES = {
    "onlinehtr": ("PellelNitram/xournalpp-htr-online-htr", "ink"),
    "ppocr": ("metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx", "ctc"),
    "cyrillic": ("Kansallisarkisto/cyrillic-large-handwritten-onnx", "vision"),
    "trocr": ("Mievst/trocr-base-handwritten-ru-ONNX", "vision"),
}
LIMIT = 400 * 1024 * 1024


def session(path):
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    opts.inter_op_num_threads = 1
    return ort.InferenceSession(str(path), sess_options=opts, providers=["CPUExecutionProvider"])


def load_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def single(values):
    if len(values) != 1:
        raise ValueError("Unexpected ONNX signature: " + str([v.name for v in values]))
    return values[0]


def freeze_positional_resize(model, image_shape):
    """Specialize only the positional interpolation to the packaged image size.

    Evaluate its upstream dependency subgraph with the ONNX reference evaluator,
    not ORT's restricted cubic kernel. Reject any pixel-dependent interpolation.
    """
    from onnx.reference import ReferenceEvaluator
    from onnx import numpy_helper, helper

    graph = model.graph
    for dim, value in zip(graph.input[0].type.tensor_type.shape.dim, image_shape):
        dim.dim_value = value
    inferred = onnx.shape_inference.infer_shapes(model, data_prop=True)
    shapes = {}
    for value in list(inferred.graph.input)+list(inferred.graph.value_info)+list(inferred.graph.output):
        dims = value.type.tensor_type.shape.dim
        if dims and all(dim.HasField("dim_value") for dim in dims):
            shapes[value.name] = [dim.dim_value for dim in dims]
    shapes[graph.input[0].name] = image_shape
    matches = [node for node in graph.node
               if node.op_type == "Resize" and node.name == "/embeddings/Resize"]
    if len(matches) != 1 or image_shape is None:
        raise ValueError("Expected one fixed-size positional interpolation")
    target = matches[0]
    producer = {output: node for node in graph.node for output in node.output}
    initializers = {v.name: v for v in graph.initializer}
    inputs = {v.name for v in graph.input}
    if len(inputs) != 1:
        raise ValueError("Unexpected encoder inputs")
    required = set()
    constants = set()
    shape_nodes = set()

    def visit(name):
        if not name or name in constants:
            return
        if name in initializers:
            constants.add(name)
            return
        if name in inputs:
            raise ValueError("Positional interpolation depends on pixel values")
        node = producer[name]
        if node.name in required:
            return
        if node.op_type == "Shape" and node.input[0] in shapes:
            shape_nodes.add(node.name)
        else:
            for value in node.input:
                visit(value)
        required.add(node.name)

    for name in target.input:
        visit(name)
    nodes = []
    for node in graph.node:
        if node.name not in required:
            continue
        if node.name in shape_nodes:
            attrs = {a.name: helper.get_attribute_value(a) for a in node.attribute}
            dims = np.asarray(shapes[node.input[0]], dtype=np.int64)[attrs.get("start",0):attrs.get("end",len(image_shape))]
            nodes.append(helper.make_node("Constant", [], list(node.output),
                         value=numpy_helper.from_array(dims)))
        else:
            nodes.append(node)
    nodes.append(target)
    sub = helper.make_model(helper.make_graph(nodes, "position_grid", [],
        [helper.make_tensor_value_info(target.output[0], onnx.TensorProto.FLOAT, None)],
        [initializers[name] for name in sorted(constants)]),
        opset_imports=list(model.opset_import))
    sub.ir_version = model.ir_version
    result = ReferenceEvaluator(sub).run(None, {})[0]
    if result.dtype != np.float32 or not np.isfinite(result).all() or result.nbytes > 32*1024*1024:
        raise ValueError("Invalid positional interpolation result")
    graph.initializer.append(numpy_helper.from_array(result, target.output[0]))
    graph.node.remove(target)
    # Remove dead ancestors so unsupported dynamic shape paths cannot execute.
    needed = {value.name for value in graph.output}
    live = []
    for node in reversed(graph.node):
        if any(value in needed for value in node.output):
            live.append(node)
            needed.update(value for value in node.input if value)
    del graph.node[:]
    graph.node.extend(reversed(live))
    print(json.dumps({"fixed_position_grid":list(result.shape),"image_shape":image_shape}),flush=True)


def portable_graph(path, dinov2=False, image_shape=None):
    model = onnx.load(str(path))
    # GatherBlockQuantized uses INT4 tensor types introduced in opset 21.
    # Convert operator schemas before quantization; simply raising the
    # opset number leaves legacy ReduceMean axes attributes invalid.
    opset = next(v.version for v in model.opset_import if v.domain == "")
    if opset < 21:
        model = onnx.version_converter.convert_version(model, 21)
    if dinov2:
        freeze_positional_resize(model, image_shape)
    return model


def prepare(model_id, revision, dest):
    repo, kind = SOURCES[model_id]
    if not re.fullmatch(r"[a-f0-9]{40}", revision):
        raise ValueError("Immutable Hub commit required")
    dest.mkdir(parents=True, exist_ok=False)
    m = {"id": model_id, "kind": kind, "version": 1, "files": {}, "provenance": {"repo": repo, "revision": revision}}
    started = time.monotonic()

    def download(name):
        return pathlib.Path(hf.hf_hub_download(repo, name, revision=revision))

    def put(role, source, name=None):
        target = dest / (name or source.name)
        shutil.copyfile(source, target)
        with target.open("rb") as stream:
            sha = hashlib.file_digest(stream, "sha256").hexdigest()
        m["files"][role] = {"name": target.name, "sha256": sha}
        return target

    def total():
        return sum((dest / e["name"]).stat().st_size for e in m["files"].values())

    if kind == "ink":
        path = put("model", download("model.onnx"))
        config = load_json(put("config", download("config.json")))
        print(json.dumps({"charset_count":len(config["charset"]),"charset_type":type(config["charset"]).__name__,"features":config.get("features")},ensure_ascii=False),flush=True)
        s = session(path)
        out = s.run(["log_probs"], {"ink": np.zeros((32, 1, 3), np.float32)})[0]
        if out.ndim != 3 or out.shape[1:] != (1, len(config["charset"]) + 1):
            raise ValueError("Unexpected OnlineHTR output")
    elif kind == "ctc":
        path = put("model", download("inference.onnx"))
        cfg = yaml.safe_load(download("inference.yml").read_text(encoding="utf-8"))
        dictionary = cfg["PostProcess"]["character_dict"]
        if not isinstance(dictionary, list) or not all(isinstance(c, str) and len(c) == 1 for c in dictionary):
            raise ValueError("Unsupported OCR dictionary")
        s = session(path)
        inp = single(s.get_inputs())
        output = single(s.get_outputs()).name
        width = inp.shape[3] if isinstance(inp.shape[3], int) else 320
        height = inp.shape[2] if isinstance(inp.shape[2], int) else 48
        out = s.run([output], {inp.name: np.ones((1, 3, height, width), np.float32)})[0]
        if out.shape[-1] == len(dictionary)+2 and " " not in dictionary:
            dictionary.append(" ")
        if out.ndim != 3 or out.shape[-1] != len(dictionary)+1:
            raise ValueError("PP-OCR dictionary/class count mismatch")
        m.update(input={"name":inp.name,"width":width,"height":height,"mean":[.5]*3,"std":[.5]*3,"order":"bgr"},output=output,charset="".join(dictionary),blank=0)
    else:
        config = load_json(download("config.json"))
        prep = load_json(download("preprocessor_config.json"))
        generation = {**config, **load_json(download("generation_config.json"))} if model_id=="cyrillic" else config
        size=prep["size"]
        width=size["width"] if isinstance(size,dict) else size
        height=size["height"] if isinstance(size,dict) else size
        with tempfile.TemporaryDirectory(prefix="uib-quantize-") as temporary:
            for role in ("encoder", "decoder"):
                source=pathlib.Path(temporary)/(role+".onnx")
                original=download(("onnx/" if model_id=="trocr" else "")+role+"_model.onnx")
                # Weight-only int4 preserves floating point convolutions, unlike
                # upstream TrOCR INT8 ConvInteger, and compresses embeddings too.
                quantizer=MatMulNBitsQuantizer(
                    portable_graph(original, dinov2=model_id=="cyrillic" and role=="encoder", image_shape=[1,3,height,width]),
                    algo_config=DefaultWeightOnlyQuantConfig(
                        block_size=32, is_symmetric=True, bits=4,
                        op_types_to_quantize=("MatMul","Gather"),
                        quant_axes=(("MatMul",0),("Gather",1))))
                quantizer.process()
                quantizer.model.save_model_to_file(str(source),use_external_data_format=False)
                onnx.checker.check_model(str(source))
                put(role,source,role+".onnx")
            bundle=pathlib.Path(temporary)/"tokenizer-bundle.json"
            bundle.write_text(json.dumps({"tokenizer":load_json(download("tokenizer.json")),"config":load_json(download("tokenizer_config.json"))},ensure_ascii=False),encoding="utf-8")
            put("tokenizer",bundle)
        if total()>LIMIT:
            raise ValueError(f"Quantized model exceeds browser package limit: {total()} > {LIMIT} bytes")
        enc,dec=session(dest/"encoder.onnx"),session(dest/"decoder.onnx")
        inp=single(enc.get_inputs())
        if {v.name for v in dec.get_inputs()}!={"input_ids","encoder_hidden_states"}:
            raise ValueError("Decoder requires a different execution contract")
        start,eos=generation["decoder_start_token_id"],generation["eos_token_id"]
        hidden=enc.run(["last_hidden_state"],{inp.name:np.ones((1,3,height,width),np.float32)})[0]
        out=dec.run(["logits"],{"input_ids":np.array([[start]],dtype=np.int64),"encoder_hidden_states":hidden})[0]
        if out.ndim!=3 or not isinstance(eos,int):
            raise ValueError("Unsupported decoder output")
        m.update(input={"name":inp.name,"width":width,"height":height,"mean":prep["image_mean"],"std":prep["image_std"],"order":"rgb","stretch":True},output="last_hidden_state",decoder={"ids":"input_ids","hidden":"encoder_hidden_states","output":"logits","start":start,"eos":eos})
    if not np.isfinite(out).all() or total()>LIMIT:
        raise ValueError("Invalid output or oversized package")
    (dest/"uib-model.json").write_text(json.dumps(m,ensure_ascii=False,indent=2),encoding="utf-8")
    print(json.dumps({"model":model_id,"revision":revision,"bytes":total(),"native_smoke_seconds":time.monotonic()-started,"output_shape":list(out.shape),"accuracy":None}))


if __name__=="__main__":
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model",choices=SOURCES)
    parser.add_argument("--revision",required=True)
    parser.add_argument("--output",type=pathlib.Path,required=True)
    args=parser.parse_args()
    prepare(args.model,args.revision,args.output)
