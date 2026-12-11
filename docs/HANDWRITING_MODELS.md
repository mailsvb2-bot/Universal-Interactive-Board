# Trained handwriting model integration
Status: experimental adapter; not production-certified. No weights or runtime bundled yet.
- English: https://huggingface.co/PellelNitram/xournalpp-htr-online-htr — MIT weights, IAM-OnDB training terms need commercial review. Input ink [T,1,3], log_probs [T,1,C], blank last. Upstream feature parity must be measured before enabling.
- Russian: https://huggingface.co/Kansallisarkisto/cyrillic-large-handwritten-onnx — Apache-2.0, historical line images, reported CER 4.06%, WER 17.32%; not validated on modern board strokes.
- Lightweight Russian: https://huggingface.co/metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx — Apache-2.0, 62.8 MB, clear handwriting, weaker cursive. Separate image preprocessing contract required.
- TrOCR-ru ONNX: https://huggingface.co/Mievst/trocr-base-handwritten-ru-ONNX — rights review required.
Do not download from the browser in strict local mode. No automatic substitution of uncertain text. Local runtime must be packaged, version pinned, integrity checked, then verified with actual model weights before UI activation.
Evaluation: tools/handwriting_metrics.py consumes independent labelled predictions and training writer identifiers. Record dataset provenance, consent/licence, model digest, device, and preprocessing version. Compare CER/WER with current baseline on identical writer-disjoint samples. Synthetic unit tests are not accuracy evidence.
