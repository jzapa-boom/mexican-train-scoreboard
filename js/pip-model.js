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
  var TARGET_SPACING = 24;  // px between neighbouring pips that the model reads best
  var MIN_SIDE = 320, MAX_SIDE = 1600;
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

  // Photos taken in a dim room come out nearly black, and the model then misses pips.
  // If even the brightest bits of the photo (the white tiles) are dim, scale the whole
  // photo up so the tiles look white again. Normal photos are left alone.
  var DIM_LEVEL = 200, WHITE_LEVEL = 230, MAX_GAIN = 8;
  function exposureGain(rgba, w, h) {
    var hist = new Uint32Array(256), n = w * h;
    for (var i = 0; i < n; i++) {
      var j = i * 4;
      hist[(rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8]++;
    }
    var want = n * 0.005, acc = 0, hi = 255;
    for (var v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= want) { hi = v; break; } }
    if (hi >= DIM_LEVEL) return 1;
    return Math.min(MAX_GAIN, WHITE_LEVEL / Math.max(hi, 1));
  }

  // RGBA pixels (w x h) -> pips. Shared by the browser and the node tests.
  async function countPixels(ort, session, rgba, w, h) {
    var W = Math.ceil(w / 16) * 16, H = Math.ceil(h / 16) * 16;
    var plane = W * H, data = new Float32Array(3 * plane);
    var k = exposureGain(rgba, w, h) / 255;
    for (var y = 0; y < H; y++) {
      var sy = Math.min(y, h - 1);
      for (var x = 0; x < W; x++) {
        var sx = Math.min(x, w - 1), i = (sy * w + sx) * 4, o = y * W + x;
        data[o] = Math.min(1, rgba[i] * k); data[plane + o] = Math.min(1, rgba[i + 1] * k);
        data[2 * plane + o] = Math.min(1, rgba[i + 2] * k);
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
    var px = ctx.getImageData(0, 0, w, h).data;
    var r = await countPixels(ort, session, px, w, h);
    r.spacing = pipSpacing(r.pips, w, h);
    r.rgba = px; r.w = w; r.h = h;
    return r;
  }


  // ---- Whole tiles only -------------------------------------------------------------
  // Domino tiles are bright, colourless blobs. A blob that touches the photo edge and is
  // smaller than the whole tiles in the photo is a tile cut off by the frame: its pips
  // don't count. If there is no whole tile to compare against (one tile, white table),
  // nothing is dropped.
  function boxBlur(src, w, h, r) {
    var tmp = new Float32Array(w * h), out = new Float32Array(w * h), x, y, k, acc;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      acc = 0; for (k = -r; k <= r; k++) acc += src[y * w + Math.min(w - 1, Math.max(0, x + k))];
      tmp[y * w + x] = acc / (2 * r + 1);
    }
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      acc = 0; for (k = -r; k <= r; k++) acc += tmp[Math.min(h - 1, Math.max(0, y + k)) * w + x];
      out[y * w + x] = acc / (2 * r + 1);
    }
    return out;
  }
  function morph(m, w, h, r, grow) {   // square dilate (grow) or erode
    var out = new Uint8Array(w * h), x, y, dx, dy, v;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      v = grow ? 0 : 1;
      for (dy = -r; dy <= r && v === (grow ? 0 : 1); dy++) for (dx = -r; dx <= r; dx++) {
        var xx = x + dx, yy = y + dy, b = (xx < 0 || yy < 0 || xx >= w || yy >= h) ? (grow ? 0 : 1) : m[yy * w + xx];
        if (grow && b) { v = 1; break; }
        if (!grow && !b) { v = 0; break; }
      }
      out[y * w + x] = v;
    }
    return out;
  }
  function cutTileMask(rgba, W, H) {
    var s = 240 / Math.max(W, H), w = Math.max(1, Math.round(W * s)), h = Math.max(1, Math.round(H * s));
    var S = new Float32Array(w * h), V = new Float32Array(w * h), x, y, i;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {      // area-average downscale
      var x0 = Math.floor(x / s), x1 = Math.max(x0 + 1, Math.floor((x + 1) / s)), y0 = Math.floor(y / s), y1 = Math.max(y0 + 1, Math.floor((y + 1) / s));
      var r = 0, g = 0, b = 0, n = 0;
      for (var yy = y0; yy < Math.min(y1, H); yy++) for (var xx = x0; xx < Math.min(x1, W); xx++) {
        var o = (yy * W + xx) * 4; r += rgba[o]; g += rgba[o + 1]; b += rgba[o + 2]; n++;
      }
      r /= n; g /= n; b /= n;
      var mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      V[y * w + x] = mx / 255; S[y * w + x] = mx > 0 ? (mx - mn) / mx : 0;
    }
    var rad = Math.max(1, Math.round(Math.max(w, h) / 10));
    var bg = boxBlur(boxBlur(boxBlur(V, w, h, rad), w, h, rad), w, h, rad);
    var m = new Uint8Array(w * h);
    for (i = 0; i < w * h; i++) m[i] = (S[i] < 0.3 && V[i] > bg[i] + 0.08) ? 1 : 0;
    m = morph(morph(m, w, h, 2, true), w, h, 2, false);  // close: fill pip holes
    m = morph(morph(m, w, h, 1, false), w, h, 1, true);  // open: drop specks
    var lab = new Int32Array(w * h), comps = [], stack = [];
    for (i = 0; i < w * h; i++) {
      if (!m[i] || lab[i]) continue;
      var c = { id: comps.length + 1, area: 0, edge: false }; comps.push(c);
      lab[i] = c.id; stack.push(i);
      while (stack.length) {
        var p = stack.pop(), px = p % w, py = (p - px) / w; c.area++;
        if (px === 0 || py === 0 || px === w - 1 || py === h - 1) c.edge = true;
        for (var dy = -1; dy <= 1; dy++) for (var dx = -1; dx <= 1; dx++) {
          var qx = px + dx, qy = py + dy;
          if (qx < 0 || qy < 0 || qx >= w || qy >= h) continue;
          var q = qy * w + qx; if (m[q] && !lab[q]) { lab[q] = c.id; stack.push(q); }
        }
      }
    }
    var inner = comps.filter(function (c) { return !c.edge && c.area > 0.003 * w * h; })
                     .map(function (c) { return c.area; }).sort(function (a, b) { return a - b; });
    if (!inner.length) return null;
    var med = inner.length % 2 ? inner[inner.length >> 1] : (inner[inner.length / 2 - 1] + inner[inner.length / 2]) / 2;
    var cut = {}, any = false;
    comps.forEach(function (c) { if (c.edge && c.area < 0.9 * med) { cut[c.id] = true; any = true; } });
    if (!any) return null;
    var cm = new Uint8Array(w * h);
    for (i = 0; i < w * h; i++) cm[i] = cut[lab[i]] ? 1 : 0;
    cm = morph(morph(cm, w, h, 3, true), w, h, 3, false);
    cm = morph(cm, w, h, 1, true);
    return { mask: cm, w: w, h: h };
  }
  function dropCutTilePips(r, rgba, W, H) {
    var cm = cutTileMask(rgba, W, H);
    if (!cm) return r;
    var keep = r.pips.filter(function (p) {
      var x = Math.min(cm.w - 1, Math.floor(p.x * cm.w)), y = Math.min(cm.h - 1, Math.floor(p.y * cm.h));
      return !cm.mask[y * cm.w + x];
    });
    r.droppedCut = r.pips.length - keep.length;
    r.pips = keep; r.count = keep.length;
    return r;
  }

  function countsAgree(a, b) {
    return Math.abs(a - b) <= Math.max(3, 0.04 * Math.max(a, b));
  }

  async function countFromFile(file) {
    var loaded = await Promise.all([preload(), loadImage(file), loadORT()]);
    var session = loaded[0], im = loaded[1].im, ort = loaded[2];
    // Read the photo at the size where neighbouring pips sit about TARGET_SPACING px apart,
    // the size the model reads best: shrink close-ups, zoom in on photos full of small pips.
    var side = LONG_SIDE, r = await countAt(ort, session, im, side);
    for (var i = 0; i < 2 && r.spacing > 0; i++) {
      var next = Math.max(MIN_SIDE, Math.min(MAX_SIDE, Math.round(side * TARGET_SPACING / r.spacing / 16) * 16));
      if (Math.abs(next - side) < 64) break;
      side = next;
      r = await countAt(ort, session, im, side);
    }
    // Second look at a different size. Hard photos (far away, steep angle) change count
    // between sizes; good photos don't. Ask for a retake instead of guessing.
    var checkSide = Math.round(side * CHECK_ZOOM / 16) * 16;
    if (checkSide > MAX_SIDE) checkSide = Math.round(side / CHECK_ZOOM / 16) * 16;
    var check = await countAt(ort, session, im, checkSide);
    if (!countsAgree(r.count, check.count)) r.unsure = true;
    dropCutTilePips(r, r.rgba, r.w, r.h);
    delete r.rgba;
    r.width = im.naturalWidth; r.height = im.naturalHeight; r.url = loaded[1].url;
    return r;
  }

  var api = { countFromFile: countFromFile, countPixels: countPixels, pipSpacing: pipSpacing, preload: preload,
              countsAgree: countsAgree, CHECK_ZOOM: CHECK_ZOOM, TARGET_SPACING: TARGET_SPACING,
              MIN_SIDE: MIN_SIDE, MAX_SIDE: MAX_SIDE, dropCutTilePips: dropCutTilePips,
              THRESHOLD: THRESHOLD, LONG_SIDE: LONG_SIDE };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PipModel = api;
})(typeof window !== "undefined" ? window : globalThis);
