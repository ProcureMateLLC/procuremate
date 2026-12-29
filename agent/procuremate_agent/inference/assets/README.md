# Bundled model: palm detector

`palm_detection_full.onnx` is MediaPipe's full-range palm detector (BlazePalm), the
reach trigger for cameras mounted at the shelf (`inference/hands.py`,
`inference/trigger.py`).

|                             |                                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------ |
| Source                      | `mediapipe/modules/palm_detection/palm_detection_full.tflite` in the `mediapipe` 0.10.21 wheel on PyPI |
| Source sha256               | `1b14e9422c6ad006cde6581a46c8b90dd573c07ab7f3934b5589e7cea3f89a54`                                     |
| Licence                     | Apache-2.0, `LICENSE-mediapipe.txt` (copied from the wheel)                                            |
| Conversion                  | tf2onnx 1.16.1, opset 17, initializers renamed by first use                                            |
| Artifact sha256             | `2fddf9e20100bf227f7d2911273229a81d3cdd19052463dfb82fa3e490245802`                                     |
| Parity with TensorFlow Lite | 2.1e-4 relative, worst output                                                                          |

Rebuild it byte for byte, verifying every hash above:

```
uv run agent/scripts/export_hand_model.py --output-dir <new dir>
```

The helper refuses to load any other bytes (`load_bundled_hand_model`). Palm
boxes and keypoints stay in memory for reach geometry and crop placement; none
is stored or sent.
