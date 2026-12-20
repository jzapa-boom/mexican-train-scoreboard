/*
 * On-device domino pip counter, version 2: a small trained neural network.
 * No AI service, no server, no per-photo cost. Runs on the phone with ONNX Runtime Web.
 *
 * The model (models/pipnet.onnx, ~0.6 MB) outputs a heat map of pip centres at 1/4 of
 * the input size; local maxima above a threshold are pips. It was trained on
 * computer-generated domino scenes (any pip colour, wood/plain tables, shadows,
 * angles) and checked against real photos. Training code: see models/README.md.
 *
 * Usage: const r = await PipModel.countFromFile(file);
 *   r = { count, pips: [{x, y, score}] (x, y as 0-1 of the photo), width, height,
 *         unsure, url }   unsure = the photo is hard to read: ask for a retake.
 */
(function (root) {
  var ORT_VERSION = "1.22.0";
  var ORT_BASE = "https://unpkg.com/onnxruntime-web@" + ORT_VERSION + "/dist/";
  var MODEL_URL = "/models/pipnet.onnx";
  var LONG_SIDE = 1024;     // working size; pips come out ~8-30 px wide
  var THRESHOLD = 0.4;      // heat-map score that counts as a pip
  var DOUBT_LOW = 0.2;      // scores between DOUBT_LOW and DOUBT_HIGH are "maybe" pips
  var DOUBT_HIGH = 0.55;

  var ortPromise = null, sessionPromise = null;
  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = src; s.async = true;
      s.onload = resolve;
      s.onerror = function () { reject(new Error("counter failed to load, check your connection")); };
      document.head.appendChild(s);
    });
  }
  function loadORT() {
    if (!ortPromise) {
      ortPromise = loadScript(ORT_BASE + "ort.wasm.min.js").then(function () {
        var ort = root.ort;
        ort.env.wasm.wasmPaths = ORT_BASE;
        ort.env.wasm.numThreads = 1; // threads need cross-origin isolation, which the app doesn't have
        return ort;
      }, function (e) { ortPromise = null; throw e; });
    }
    return ortPromise;
  }
  function preload() {
    if (!sessionPromise) {
      sessionPromise = loadORT().then(function (ort) {
        return ort.InferenceSession.create(MODEL_URL, { executionProviders: ["wasm"] });
      }).catch(function (e) { sessionPromise = null; throw e; });
    }
    return sessionPromise;
  }

  function loadImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var im = new Image();
      im.onload = function () { resolve({ im: im, url: url }); };
      im.onerror = function () { URL.revokeObjectURL(url); reject(new Error("couldn't read that photo")); };
      im.src = url;
    });
  }

  // RGBA pixels (w x h) -> pips. Shared by the browser and the node tests.
  async function countPixels(ort, session, rgba, w, h) {
    var W = Math.ceil(w / 16) * 16, H = Math.ceil(h / 16) * 16;
    var plane = W * H, data = new Float32Array(3 * plane);
    for (var y = 0; y < H; y++) {
      var sy = Math.min(y, h - 1);
      for (var x = 0; x < W; x++) {
        var sx = Math.min(x, w - 1), i = (sy * w + sx) * 4, o = y * W + x;
        data[o] = rgba[i] / 255; data[plane + o] = rgba[i + 1] / 255; data[2 * plane + o] = rgba[i + 2] / 255;
      }
    }
    var out = await session.run({ image: new ort.Tensor("float32", data, [1, 3, H, W]) });
    var peaks = out.peaks, pd = peaks.data, ph = peaks.dims[2], pw = peaks.dims[3];
    var pips = [], doubtful = 0;
    for (var py = 0; py < ph; py++) {
      for (var px = 0; px < pw; px++) {
        var v = pd[py * pw + px];
        if (v < DOUBT_LOW) continue;
        var cx = px * 4 + 2, cy = py * 4 + 2;
        if (cx >= w || cy >= h) continue;
        if (v < DOUBT_HIGH) doubtful++;
        if (v >= THRESHOLD) pips.push({ x: cx / w, y: cy / h, score: v });
      }
    }
    // Many "maybe" pips means the photo is hard to read (blurry, far away, steep angle).
    var unsure = pips.length === 0 || doubtful > Math.max(3, pips.length * 0.15);
    return { count: pips.length, pips: pips, unsure: unsure, doubtful: doubtful };
  }

  async function countFromFile(file) {
    var loaded = await Promise.all([preload(), loadImage(file), loadORT()]);
    var session = loaded[0], im = loaded[1].im, ort = loaded[2];
    var s = Math.min(1, LONG_SIDE / Math.max(im.naturalWidth, im.naturalHeight));
    if (Math.max(im.naturalWidth, im.naturalHeight) < 700) s = LONG_SIDE / Math.max(im.naturalWidth, im.naturalHeight);
    var w = Math.round(im.naturalWidth * s), h = Math.round(im.naturalHeight * s);
    var canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    var ctx = canvas.getContext("2d");
    ctx.drawImage(im, 0, 0, w, h);
    var rgba = ctx.getImageData(0, 0, w, h).data;
    var r = await countPixels(ort, session, rgba, w, h);
    r.width = im.naturalWidth; r.height = im.naturalHeight; r.url = loaded[1].url;
    return r;
  }

  var api = { countFromFile: countFromFile, countPixels: countPixels, preload: preload,
              THRESHOLD: THRESHOLD };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PipModel = api;
})(typeof window !== "undefined" ? window : globalThis);
