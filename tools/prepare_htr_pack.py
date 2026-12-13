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
# Exact revisions from successful model execution run 49083588001.
REVISIONS = {
    "onlinehtr": "8617596afc7e01f3052a28d4dd5e1583873089a8",
    "trocr": "fcf1dd092bfb4f922a128bb0fa26a57c01c0db55",
    "cyrillic": "ee69702c72c1a84b1d478f3b0ef494819ff9bc83",
    "ppocr": "c2729b6518d68bf9746aaf5cea5c27e35c2b5cea",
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


def fast_cubic_resize(node, arrays, opsets):
    """Apply the exact separable ONNX cubic kernel using 1D basis matrices."""
    from onnx import helper, numpy_helper
    from onnx.reference import ReferenceEvaluator

    attrs = {a.name: helper.get_attribute_value(a) for a in node.attribute}
    if attrs.get("mode") != b"cubic" or attrs.get("antialias",0):
        raise ValueError("Unsupported positional cubic kernel")
    if attrs.get("extrapolation_value",0.0)!=0 or attrs.get("coordinate_transformation_mode",b"half_pixel") == b"tf_crop_and_resize":
        raise ValueError("ROI-dependent interpolation is not separable here")
    if len(node.input)>1 and node.input[1] and arrays[node.input[1]].size:
        raise ValueError("Unexpected positional ROI")
    data=arrays[node.input[0]]
    axes=list(attrs.pop("axes",range(data.ndim)))
    axes=[a%data.ndim for a in axes]
    scales=arrays[node.input[2]] if len(node.input)>2 and node.input[2] else None
    sizes=arrays[node.input[3]] if len(node.input)>3 and node.input[3] else None
    if attrs.get("keep_aspect_ratio_policy",b"stretch")!=b"stretch":
        raise ValueError("Unsupported aspect policy")
    if (scales is None)==(sizes is None):
        raise ValueError("Expected exactly one resize geometry")
    geometry=scales if scales is not None else sizes
    if len(geometry)!=len(axes) or len(set(axes))!=len(axes):
        raise ValueError("Invalid positional resize axes")
    result=data.astype(np.float64)
    for index,axis in enumerate(axes):
        n=data.shape[axis]
        scale=float(scales[index]) if scales is not None else int(sizes[index])/n
        m=int(np.floor(n*scale)) if sizes is None else int(sizes[index])
        if n<1 or m<1 or n*m>4_000_000:
            raise ValueError("Positional resize matrix too large")
        if m==n and scale==1 and attrs.get("coordinate_transformation_mode",b"half_pixel") in (b"half_pixel",b"pytorch_half_pixel",b"align_corners",b"asymmetric",b"half_pixel_symmetric"):
            continue
        # The leading axis enumerates unit basis vectors, not image channels.
        # Only the second axis is interpolated, with the original geometry.
        basis=np.eye(n,dtype=np.float64)
        geo=np.asarray([geometry[index]],dtype=geometry.dtype)
        inputs=["basis","","geometry"] if scales is not None else ["basis","","","geometry"]
        resize=helper.make_node("Resize",inputs,["out"],axes=[1],**attrs)
        graph=helper.make_graph([resize],"cubic_basis",[],
            [helper.make_empty_tensor_value_info("out")],
            [numpy_helper.from_array(basis,"basis"),numpy_helper.from_array(geo,"geometry")])
        mini=helper.make_model(graph,opset_imports=list(opsets))
        kernel=ReferenceEvaluator(mini).run(None,{})[0]
        if kernel.shape!=(n,m):
            raise ValueError("Unexpected cubic basis dimensions")
        result=np.moveaxis(np.moveaxis(result,axis,-1)@kernel,-1,axis)
        if result.nbytes>64*1024*1024:
            raise ValueError("Positional interpolation exceeds working budget")
    return result.astype(data.dtype)


def freeze_positional_resize(model, image_shape):
    """Fold only pixel-independent positional interpolation at fixed image size."""
    from onnx.reference import ReferenceEvaluator
    from onnx import numpy_helper, helper

    graph = model.graph
    if len(graph.input) != 1 or image_shape is None:
        raise ValueError("Expected fixed-size single-input encoder")
    image = graph.input[0]
    if len(image.type.tensor_type.shape.dim) != len(image_shape):
        raise ValueError("Unexpected image rank")
    for dim, value in zip(image.type.tensor_type.shape.dim, image_shape):
        if dim.HasField("dim_value") and dim.dim_value != value:
            raise ValueError("Fixed image size contradicts encoder contract")
        dim.dim_value = value
    print("position: infer shapes",flush=True)
    inferred = onnx.shape_inference.infer_shapes(model, data_prop=True)
    shapes = {}
    for value in list(inferred.graph.input)+list(inferred.graph.value_info)+list(inferred.graph.output):
        dims = value.type.tensor_type.shape.dim
        if dims and all(dim.HasField("dim_value") for dim in dims):
            shapes[value.name] = tuple(dim.dim_value for dim in dims)
    shapes[image.name] = tuple(image_shape)
    initializers = {v.name: v for v in graph.initializer}
    shapes.update({k: tuple(v.dims) for k,v in initializers.items()})
    producer = {output: node for node in graph.node for output in node.output if output}
    matches = [node for node in graph.node if node.op_type == "Resize" and node.name == "/embeddings/Resize"]
    if len(matches) != 1:
        raise ValueError("Expected one positional interpolation")
    target = matches[0]
    values = {}
    evaluating = set()
    shape_evaluating = set()

    def evaluate(node, arrays):
        # Build a tiny graph with constant inputs. The original operator and
        # attributes are unchanged, including cubic interpolation semantics.
        if node is target:
            started=time.monotonic()
            result=fast_cubic_resize(node,arrays,model.opset_import)
            print(json.dumps({"cubic_seconds":time.monotonic()-started,"shape":list(result.shape)}),flush=True)
            return [result]
        tensors = [numpy_helper.from_array(v, name) for name,v in arrays.items()]
        outputs = [helper.make_empty_tensor_value_info(name) for name in node.output if name]
        sub = helper.make_model(helper.make_graph([node], "fold", [], outputs, tensors),
                                opset_imports=list(model.opset_import))
        sub.ir_version = model.ir_version
        return ReferenceEvaluator(sub).run(None, {})

    def shape(name):
        if name in shapes:
            return shapes[name]
        if name in shape_evaluating:
            raise ValueError("Cyclic shape dependency: "+name)
        shape_evaluating.add(name)
        try:
            node = producer[name]
            attrs = {a.name: helper.get_attribute_value(a) for a in node.attribute}
            op = node.op_type
            # Explicit, value-independent shape propagation for DINOv2's
            # patch embedding path, including exported dynamic Reshape.
            if op in {"Identity","Cast","Relu","Gelu","Erf","Sqrt","LayerNormalization","Softmax","Neg","Abs"}:
                result = shape(node.input[0])
            elif op == "Transpose":
                src = shape(node.input[0])
                result = tuple(src[i] for i in attrs.get("perm",list(reversed(range(len(src))))))
            elif op == "Conv":
                src,weights = shape(node.input[0]),shape(node.input[1])
                n = len(src)-2
                strides = attrs.get("strides",[1]*n)
                dilation = attrs.get("dilations",[1]*n)
                pads = attrs.get("pads",[0]*(2*n))
                auto = attrs.get("auto_pad",b"NOTSET")
                if auto in (b"SAME_UPPER",b"SAME_LOWER"):
                    spatial = [(src[i+2]+strides[i]-1)//strides[i] for i in range(n)]
                elif auto in (b"NOTSET",b"VALID"):
                    spatial = [(src[i+2]+pads[i]+pads[i+n]-dilation[i]*(weights[i+2]-1)-1)//strides[i]+1 for i in range(n)]
                else:
                    raise ValueError("Unknown Conv padding")
                result = (src[0],weights[0],*spatial)
            elif op == "Reshape":
                src = shape(node.input[0])
                dims = [int(x) for x in constant(node.input[1]).reshape(-1)]
                if not attrs.get("allowzero",0):
                    dims = [src[i] if x==0 else x for i,x in enumerate(dims)]
                if dims.count(-1)>1 or any(x< -1 for x in dims):
                    raise ValueError("Invalid Reshape")
                count = int(np.prod(src,dtype=np.int64))
                known = int(np.prod([x for x in dims if x!=-1],dtype=np.int64))
                if -1 in dims:
                    if not known or count%known:
                        raise ValueError("Invalid inferred Reshape")
                    dims[dims.index(-1)] = count//known
                if int(np.prod(dims,dtype=np.int64))!=count:
                    raise ValueError("Reshape changes element count")
                result = tuple(dims)
            elif op == "Flatten":
                src=shape(node.input[0])
                axis=attrs.get("axis",1)
                if axis<0:
                    axis+=len(src)
                result=(int(np.prod(src[:axis])),int(np.prod(src[axis:])))
            elif op in {"Add","Sub","Mul","Div","Pow","Where","Equal","Less","Greater"}:
                result = np.broadcast_shapes(*(shape(v) for v in node.input if v))
            elif op == "Concat":
                parts=[shape(v) for v in node.input]
                axis=attrs["axis"]%len(parts[0])
                if any(len(p)!=len(parts[0]) or any(p[i]!=parts[0][i] for i in range(len(p)) if i!=axis) for p in parts):
                    raise ValueError("Invalid Concat shape")
                result=tuple(sum(p[i] for p in parts) if i==axis else parts[0][i] for i in range(len(parts[0])))
            else:
                result=constant(name).shape
            shapes[name]=tuple(result)
            return shapes[name]
        finally:
            shape_evaluating.remove(name)

    def constant(name):
        if name in values:
            return values[name]
        if name in initializers:
            return numpy_helper.to_array(initializers[name])
        if name==image.name:
            raise ValueError("Positional interpolation depends on pixel values: "+name)
        if name in evaluating:
            raise ValueError("Cyclic constant dependency: "+name)
        evaluating.add(name)
        try:
            node=producer[name]
            attrs={a.name:helper.get_attribute_value(a) for a in node.attribute}
            if node.op_type=="Shape":
                dims=shape(node.input[0])
                result=np.asarray(dims[attrs.get("start",0):attrs.get("end",len(dims))],dtype=np.int64)
                values[name]=result
            elif node.op_type=="Size":
                values[name]=np.asarray(np.prod(shape(node.input[0])),dtype=np.int64)
            else:
                arrays={v:constant(v) for v in node.input if v}
                result=evaluate(node,arrays)
                values.update(zip([v for v in node.output if v],result))
            return values[name]
        except Exception as exc:
            raise ValueError(f"Cannot prove constant {name} via {producer[name].op_type}") from exc
        finally:
            evaluating.remove(name)

    print("position: evaluate constant dependencies",flush=True)
    result=constant(target.output[0])
    if result.dtype!=np.float32 or not np.isfinite(result).all() or result.nbytes>32*1024*1024:
        raise ValueError("Invalid positional interpolation result")
    graph.initializer.append(numpy_helper.from_array(result,target.output[0]))
    graph.node.remove(target)
    needed={value.name for value in graph.output}
    live=[]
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
        # Reuse an already cached immutable file without a remote HEAD request.
        cached = hf.try_to_load_from_cache(repo, name, revision=revision)
        if isinstance(cached, str) and pathlib.Path(cached).is_file():
            return pathlib.Path(cached)
        for attempt in range(4):
            try:
                return pathlib.Path(hf.hf_hub_download(repo, name, revision=revision))
            except hf.errors.HfHubHTTPError as exc:
                if exc.response is None or exc.response.status_code not in (429, 502, 503, 504) or attempt == 3:
                    raise
                delay = 30 * (2 ** attempt)
                retry_after = exc.response.headers.get("Retry-After", "")
                if retry_after.isdigit():
                    delay = max(delay, min(300, int(retry_after)))
                print(f"Hub temporarily unavailable for {model_id}/{name}; retry in {delay}s", flush=True)
                time.sleep(delay)
        raise RuntimeError("Unreachable download retry state")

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
        if np.all(out>=0) and np.all(out<=1.00001) and np.allclose(out.sum(axis=-1),1,atol=1e-3):
            ctc_format="probabilities"
        elif np.allclose(np.exp(out).sum(axis=-1),1,atol=1e-3):
            ctc_format="log_probs"
        else:
            ctc_format="logits"
        m.update(input={"name":inp.name,"width":width,"height":height,"mean":[.5]*3,"std":[.5]*3,"order":"bgr","layout":"ctc-pad"},output=output,charset="".join(dictionary),blank=0,ctcFormat=ctc_format)
        print(json.dumps({"ctc_format":ctc_format}),flush=True)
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
                print(f"prepare {model_id}/{role}: download",flush=True)
                original=download(("onnx/" if model_id=="trocr" else "")+role+"_model.onnx")
                print(f"prepare {model_id}/{role}: graph conversion and quantization",flush=True)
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
