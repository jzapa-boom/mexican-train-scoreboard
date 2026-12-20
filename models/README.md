# PipNet: on-phone domino pip finder

`pipnet.onnx` is a small convolutional network (about 148k weights, ~0.6 MB) written for this app.
`js/pip-model.js` runs it in the browser with ONNX Runtime Web (WASM, single thread). No AI service,
no server, no per-photo cost.

- **Input:** `image`, float32 `1x3xHxW` RGB in 0..1, with H and W multiples of 16. The app resizes photos so the long side is 1024 px.
- **Output:** `peaks`, float32 `1x1x(H/4)x(W/4)`. Pip-centre scores (0..1), already reduced to local maxima (5x5). Cells at or above the threshold (0.4) are pips.

## How it was trained
- **Data:** procedurally generated domino scenes with exact pip positions. That covers double-12 layouts, any pip colour, wood and plain tables, shadows, slight perspective, blur and JPEG. It also includes "not a pip" distractors: dark spots, text, round buttons and textured divider bars.
- **Method:** CenterNet-style focal loss on a Gaussian heat map at 1/4 resolution, AdamW with a one-cycle schedule, on CPU.
- **Where the code lives:** training code, the scene generator and test scripts are in the project files under `on-device-pip-counter/pipnet/`. The app owner's real photos are kept out of training and used only as the test set.
- **License:** the architecture and weights are original to this project, so there is no third-party model license. ONNX Runtime Web is MIT.
