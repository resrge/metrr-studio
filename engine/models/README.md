# Models

- `selfie_segmentation.onnx`: MediaPipe Selfie Segmentation (Google, Apache-2.0), converted to
  ONNX by Katsuya Hyodo (PINTO model zoo), as shipped by obs-backgroundremoval. See
  `selfie_segmentation.onnx.license`. Used by the Background removal effect (0.23): 256×256 RGB in
  (0–1), a 256×256 person mask out.
- ONNX Runtime (Microsoft, MIT) runs it; `scripts/setup-onnxruntime.js` downloads it next to
  `engine.node` and copies its licence here.
