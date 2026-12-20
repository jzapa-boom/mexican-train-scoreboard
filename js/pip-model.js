/*
 * On-device domino pip counter, version 2: a small trained neural network.
 * No AI service, no server, no per-photo cost. Runs on the phone with ONNX Runtime Web.
 *
 * The model (models/pipnet.onnx, ~0.6 MB) outputs a heat map of pip centres at 1/4 of
 * the input size; local maxima above a threshold are pips. It was trained on
 * computer-generated domino scenes (any pip colour, wood/plain tables, shadows,
 * angles) plus real photos from the CC BY 4.0 "Pip Counter" dataset on Roboflow
 * Universe (credits in models/README.md).
 *
 * Usage: const r = await PipModel.countFromFile(file);
 *   r = { count, pips: [{x, y, score}] (x, y as 0-1 of the photo), width, height,
 *         unsure, url }   unsure = the photo is hard to read: ask for a retake.
 */
(function (root) {
  var ORT_VERSION = "1.22.0";
  var ORT_BASE = "https://unpkg.com/onnxruntime-web@" + ORT_VERSION + "/dist/";
  var MODEL_URL = "/models/pipnet.onnx";
  var LONG_SIDE = 640;      // working size the model reads best at (pips ~10-25 px apart)
  var THRESHOLD = 0.6;      // heat-map score that counts as a pip
  var SURE = 0.75;          // average pip score below this = photo too hard to read
  var CHECK_ZOOM = 1.3;     // second look at 1.3x the size; a sure photo gives the same count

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
    var pips = [], sum = 0;
    for (var py = 0; py < ph; py++) {
      for (var px = 0; px < pw; px++) {
        var v = pd[py * pw + px];
        if (v < THRESHOLD) continue;
        var cx = px * 4 + 2, cy = py * 4 + 2;
        if (cx >= w || cy >= h) continue;
        pips.push({ x: cx / w, y: cy / h, score: v }); sum += v;
      }
    }
    // When the model is only half-sure about its pips on average, the photo is hard to
    // read (far away, steep angle, blurry): better to ask for a retake than to guess.
    var confidence = pips.length ? sum / pips.length : 0;
    var unsure = pips.length === 0 || confidence < SURE;
    return { count: pips.length, pips: pips, unsure: unsure, confidence: confidence };
  }

  // Median distance from each pip to its nearest neighbour, in working-size pixels.
  function pipSpacing(pips, w, h) {
    if (pips.length < 2) return 0;
    var d = pips.map(function (p, i) {
      var m = Infinity;
      for (var j = 0; j < pips.length; j++) if (j !== i) {
        var v = Math.hypot((p.x - pips[j].x) * w, (p.y - pips[j].y) * h); if (v < m) m = v;
      }
      return m;
    }).sort(function (a, b) { return a - b; });
    return d[d.length >> 1];
  }

  async function countAt(ort, session, im, longSide) {
    var s = longSide / Math.max(im.naturalWidth, im.naturalHeight);
    var w = Math.round(im.naturalWidth * s), h = Math.round(im.naturalHeight * s);
    // Shrink in halves first: one big drawImage step skips pixels and blurs pips unevenly.
    var src = im, sw = im.naturalWidth, sh = im.naturalHeight;
    while (sw / 2 >= w * 1.5) {
      var half = document.createElement("canvas");
      half.width = Math.round(sw / 2); half.height = Math.round(sh / 2);
      var hc = half.getContext("2d"); hc.imageSmoothingQuality = "high";
      hc.drawImage(src, 0, 0, half.width, half.height);
      src = half; sw = half.width; sh = half.height;
    }
    var canvas = document.createElement("canvas");
    canvas.width = w; canvas.height = h;
    var ctx = canvas.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(src, 0, 0, w, h);
    var r = await countPixels(ort, session, ctx.getImageData(0, 0, w, h).data, w, h);
    r.spacing = pipSpacing(r.pips, w, h);
    return r;
  }

  function countsAgree(a, b) {
    return Math.abs(a - b) <= Math.max(3, 0.04 * Math.max(a, b));
  }

  async function countFromFile(file) {
    var loaded = await Promise.all([preload(), loadImage(file), loadORT()]);
    var session = loaded[0], im = loaded[1].im, ort = loaded[2];
    var r = await countAt(ort, session, im, LONG_SIDE);
    // Close-up photo (pips far apart): shrink it so pips come out at the size the model knows best.
    var side = LONG_SIDE;
    if (r.spacing > 30) {
      side = Math.max(320, Math.round(LONG_SIDE * 20 / r.spacing / 16) * 16);
      r = await countAt(ort, session, im, side);
    }
    // Second look at a slightly bigger size. Hard photos (far away, steep angle) change count
    // between sizes; good photos don't. Ask for a retake instead of guessing.
    var check = await countAt(ort, session, im, Math.round(side * CHECK_ZOOM / 16) * 16);
    if (!countsAgree(r.count, check.count)) r.unsure = true;
    r.width = im.naturalWidth; r.height = im.naturalHeight; r.url = loaded[1].url;
    return r;
  }

  var api = { countFromFile: countFromFile, countPixels: countPixels, pipSpacing: pipSpacing, preload: preload,
              countsAgree: countsAgree, CHECK_ZOOM: CHECK_ZOOM,
              THRESHOLD: THRESHOLD, LONG_SIDE: LONG_SIDE };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PipModel = api;
})(typeof window !== "undefined" ? window : globalThis);
