# PipNet: on-phone domino pip finder

`pipnet.onnx` is a small convolutional network (about 148k weights, ~0.6 MB) written for this app.
`js/pip-model.js` runs it in the browser with ONNX Runtime Web (WASM, single thread). No AI service,
no server, no per-photo cost.

- **Input:** `image`, float32 `1x3xHxW` RGB in 0..1, with H and W multiples of 16. The app first reads the photo at 640 px on the long side, then resizes it (320 to 1600 px, up to two steps) so neighbouring pips sit about 24 px apart, which is where the model reads best: close-ups shrink, photos full of small pips zoom in. It then takes a second look at 1.3x that size (or 1/1.3x past 1600 px): if the two counts differ by more than max(3, 4%), it asks for a retake. Pips on a tile cut off by the photo edge are dropped (whole tiles only): see `dropCutTilePips` in `js/pip-model.js`.
- **Output:** `peaks`, float32 `1x1x(H/4)x(W/4)`. Pip-centre scores (0..1), already reduced to local maxima (5x5). Cells at or above the threshold (0.6) are pips.

## How it was trained
- **Data:** procedurally generated domino scenes with exact pip positions. That covers double-12 layouts, any pip colour, wood and plain tables, shadows, slight perspective, blur and JPEG. It also includes "not a pip" distractors: dark spots, text, round buttons and textured divider bars.
- **Real photos (version 2):** fine-tuned on a 50/50 mix of generated scenes and the 183 training photos of the public "Pip Counter" dataset (every pip labelled), with random scale, rotation, colour and JPEG changes. Its 90 validation and test photos were held out for scoring.
- **Method:** CenterNet-style focal loss on a Gaussian heat map at 1/4 resolution, AdamW with a one-cycle schedule, on CPU.
- **Where the code lives:** training code, the scene generator and test scripts are in the project files under `on-device-pip-counter/pipnet/`. The app owner's real photos are kept out of training and used only as the test set.
- **License:** the architecture is original to this project, so there is no third-party model license. ONNX Runtime Web is MIT.

## Credits
The weights were trained in part on the "Pip Counter" dataset by Pip Counter on Roboflow Universe
(https://universe.roboflow.com/pip-counter-tjc65/pip-counter), licensed CC BY 4.0
(https://creativecommons.org/licenses/by/4.0/). The dataset was not changed; it was used as training data.
