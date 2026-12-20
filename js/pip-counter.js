/*
 * On-device domino pip counter (no AI, no server, no API key).
 * JavaScript port of the April 2026 OpenCV prototype (pip_counter.py), which
 * counted 82/82 on both test photos (wood and marble tables).
 *
 * Method: normalise to ~1600px tall, take the LAB lightness channel, run Hough
 * circle detection at 7 sensitivities, keep only dark circles on a bright tile,
 * and count circles found in at least 4 of the 7 runs. Works for any pip colour.
 *
 * Usage (browser): const n = await PipCounter.countFromFile(file);
 *   Throws an error with code "unsure" when the photo can't be read reliably.
 * Usage (tests):   PipCounter.countPips(cv, rgbaMat)
 */
(function (root) {
  var OPENCV_URL = "https://unpkg.com/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js";
  var TARGET_H = 1600;
  var PARAM2_VALUES = [16, 17, 18, 19, 20, 21, 22];
  var GRID_SIZE = 12;
  var MAJORITY = Math.floor(PARAM2_VALUES.length / 2) + 1; // 4 of 7

  // Mean of `img` inside a circle (filled if thickness < 0) drawn the same way
  // cv2.circle does, computed on a small region so it stays fast.
  function circleMean(cv, img, cx, cy, radius, thickness) {
    var pad = radius + (thickness > 0 ? Math.ceil(thickness / 2) : 0) + 2;
    var x0 = Math.max(0, cx - pad), y0 = Math.max(0, cy - pad);
    var x1 = Math.min(img.cols, cx + pad + 1), y1 = Math.min(img.rows, cy + pad + 1);
    if (x1 <= x0 || y1 <= y0) return 0;
    var rect = new cv.Rect(x0, y0, x1 - x0, y1 - y0);
    var roi = img.roi(rect);
    var mask = cv.Mat.zeros(rect.height, rect.width, cv.CV_8UC1);
    cv.circle(mask, new cv.Point(cx - x0, cy - y0), radius, new cv.Scalar(255), thickness);
    var m = cv.mean(roi, mask)[0];
    roi.delete(); mask.delete();
    return m;
  }

  // Tile surface around a candidate pip, read from a thin ring just outside it.
  // Returns the ring's median and 75th percentile brightness. A plain average
  // failed on tiles with many pips (9s, 11s, 12s), where the ring also crosses
  // neighbouring pips, the divider bar or the tile edge, and on tiles in shade.
  function ringStats(cv, img, cx, cy, radius, thickness) {
    var pad = radius + Math.ceil(thickness / 2) + 2;
    var x0 = Math.max(0, cx - pad), y0 = Math.max(0, cy - pad);
    var x1 = Math.min(img.cols, cx + pad + 1), y1 = Math.min(img.rows, cy + pad + 1);
    if (x1 <= x0 || y1 <= y0) return { median: 0, high: 0, slices: [] };
    var rect = new cv.Rect(x0, y0, x1 - x0, y1 - y0);
    var roi = img.roi(rect).clone();
    var mask = cv.Mat.zeros(rect.height, rect.width, cv.CV_8UC1);
    cv.circle(mask, new cv.Point(cx - x0, cy - y0), radius, new cv.Scalar(255), thickness);
    var v = [], slices = [[], [], [], [], [], [], [], []];
    var md = mask.data, rd = roi.data, w = rect.width;
    for (var i = 0; i < md.length; i++) {
      if (!md[i]) continue;
      var a = Math.atan2(Math.floor(i / w) + y0 - cy, (i % w) + x0 - cx);
      v.push(rd[i]);
      slices[Math.floor(((a + Math.PI) / (2 * Math.PI)) * 8) & 7].push(rd[i]);
    }
    roi.delete(); mask.delete();
    return { median: pct(v, 0.5), high: pct(v, 0.75), slices: slices.map(function (sl) { return pct(sl, 0.75); }) };
  }
  function pct(v, p) { if (!v.length) return 0; v.sort(function (a, b) { return a - b; }); return v[Math.floor(v.length * p)]; }

  // Pip size depends on how close the photo was taken, and Hough only looks for
  // pips 10-25px wide. So we count at many working sizes. Sizes that are wrong for
  // the photo find far fewer pips; among the sizes that find close to the most, we
  // take the middle count, so one size that misses or adds a pip doesn't decide it.
  var TARGET_HEIGHTS = [2400, 2000, 1600, 1300, 1100, 900, 750, 600, 500, 400, 330];
  function countPips(cv, rgba) {
    var runs = [], max = 0;
    for (var i = 0; i < TARGET_HEIGHTS.length; i++) {
      var r = countAtHeight(cv, rgba, TARGET_HEIGHTS[i]);
      r.height = TARGET_HEIGHTS[i];
      r.radius = medianR(r.pips);
      runs.push(r);
      if (r.count > max) max = r.count;
    }
    var near = runs.filter(function (r) { return r.count >= max * 0.8; });
    // When two working sizes land on the same count (or within one pip of each
    // other), that count is backed by two independent looks at the photo; take
    // the highest such one. Misses are far more common than extras (pips at a
    // tile edge or on a crowded tile drop out at some sizes), so the middle
    // count can come out low.
    var agreed = near.filter(function (r) {
      return near.some(function (o) { return o !== r && Math.abs(o.count - r.count) <= 1; });
    }).sort(function (a, b) { return b.count - a.count; });
    if (agreed.length) { agreed[0].sure = true; return agreed[0]; }
    // No two sizes agree: the photo is hard to read (taken at a steep angle,
    // from far away, blurry or dark). Still pick a best guess (for tests), but
    // mark it unsure so the app asks for a better photo instead of guessing.
    // Prefer sizes where pips come out mid-range (11-17px). Very large working
    // sizes pick up wood grain; very small ones merge pips.
    var mid = near.filter(function (r) { return r.radius >= 11 && r.radius <= 17; });
    var good = (mid.length ? mid : near).sort(function (a, b) { return a.count - b.count; });
    if (!good.length) return { count: 0, pips: [], sure: false };
    var pick = good[good.length >> 1]; // middle (upper middle when even)
    pick.sure = false;
    return pick;
  }

  function medianR(p) { if (!p.length) return 0; var a = p.map(function (x) { return x[2]; }).sort(function (x, y) { return x - y; }); return a[a.length >> 1]; }

  function countAtHeight(cv, rgba, TARGET_H) {
    var mats = [];
    function track(m) { mats.push(m); return m; }
    try {
      var img = rgba;
      var scale = TARGET_H / img.rows;
      if (Math.abs(scale - 1.0) > 0.1) {
        var resized = track(new cv.Mat());
        cv.resize(img, resized, new cv.Size(0, 0), scale, scale, cv.INTER_AREA);
        img = resized;
      }
      var rgb = track(new cv.Mat());
      cv.cvtColor(img, rgb, img.channels() === 4 ? cv.COLOR_RGBA2RGB : cv.COLOR_BGR2RGB);
      var lab = track(new cv.Mat());
      cv.cvtColor(rgb, lab, cv.COLOR_RGB2Lab);
      var planes = track(new cv.MatVector());
      cv.split(lab, planes);
      var L = track(planes.get(0));
      var blurred = track(new cv.Mat());
      cv.GaussianBlur(L, blurred, new cv.Size(9, 9), 2);

      var w = L.cols, h = L.rows;
      var votes = {};
      for (var i = 0; i < PARAM2_VALUES.length; i++) {
        var circles = new cv.Mat();
        cv.HoughCircles(blurred, circles, cv.HOUGH_GRADIENT, 1.2, 24, 70, PARAM2_VALUES[i], 10, 25);
        var d = circles.data32F;
        for (var k = 0; k + 2 < d.length; k += 3) {
          var cx = Math.trunc(d[k]), cy = Math.trunc(d[k + 1]), r = Math.trunc(d[k + 2]);
          if (cy >= h || cx >= w) continue;
          var ring = ringStats(cv, L, cx, cy, r + 8, 4);   // tile surface around the pip
          var pipMean = circleMean(cv, L, cx, cy, Math.max(1, r - 2), -1); // the pip itself
          // A pip needs bright tile around it (a tile in shade still reads ~120+),
          // must be clearly darker than that tile (wood grain or glare at a tile
          // edge isn't), and must have tile on at least 6 of 8 sides (a dark area
          // that only touches a tile at one corner doesn't).
          var lit = ring.slices.filter(function (b) { return b > (pipMean + ring.high) / 2; }).length;
          if (ring.median > 110 && pipMean < ring.median - 30 && lit >= 6) {
            var key = Math.floor(cx / GRID_SIZE) + "," + Math.floor(cy / GRID_SIZE);
            if (!votes[key]) votes[key] = { pos: [cx, cy, r], votes: 0 };
            votes[key].votes++;
          }
        }
        circles.delete();
      }
      var pips = [];
      for (var g in votes) if (votes[g].votes >= MAJORITY) pips.push(votes[g].pos);
      return { count: pips.length, pips: pips };
    } finally {
      mats.forEach(function (m) { try { m.delete(); } catch (e) {} });
    }
  }

  var cvPromise = null;
  function loadOpenCV() {
    if (cvPromise) return cvPromise;
    cvPromise = new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = OPENCV_URL;
      s.async = true;
      s.onload = function () {
        // Don't await cv itself: this build is "thenable" and resolving with it loops forever.
        var cv = root.cv;
        var done = function () { var c = root.cv; delete c.then; resolve(c); };
        if (cv && cv.Mat) done();
        else if (cv) cv.onRuntimeInitialized = done;
        else reject(new Error("counter failed to load"));
      };
      s.onerror = function () { cvPromise = null; reject(new Error("counter failed to load, check your connection")); };
      document.head.appendChild(s);
    });
    return cvPromise;
  }

  function loadImage(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var im = new Image();
      im.onload = function () { URL.revokeObjectURL(url); resolve(im); };
      im.onerror = function () { URL.revokeObjectURL(url); reject(new Error("couldn't read that photo")); };
      im.src = url;
    });
  }

  async function countFromFile(file) {
    var results = await Promise.all([loadOpenCV(), loadImage(file)]);
    var cv = results[0], im = results[1];
    // Cap very large photos to save phone memory; countPips rescales to 1600px tall.
    var s = Math.min(1, (TARGET_H * 2) / im.naturalHeight);
    var canvas = document.createElement("canvas");
    canvas.width = Math.round(im.naturalWidth * s);
    canvas.height = Math.round(im.naturalHeight * s);
    canvas.getContext("2d").drawImage(im, 0, 0, canvas.width, canvas.height);
    var mat = cv.imread(canvas);
    try {
      var r = countPips(cv, mat);
      if (!r.sure || !r.count) {
        var err = new Error("photo too hard to read");
        err.code = "unsure";
        throw err;
      }
      return r.count;
    } finally { mat.delete(); }
  }

  var api = { countPips: countPips, countFromFile: countFromFile, preload: loadOpenCV };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.PipCounter = api;
})(typeof window !== "undefined" ? window : globalThis);
