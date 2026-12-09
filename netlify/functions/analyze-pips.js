// ── Access control ──────────────────────────────────────────────────────────
// Camera AI costs money per call (3 Gemini calls per photo), so only signed-in
// Game Night+ (Pro) users may use it. The app sends the user's Firebase ID token.
// We read entitlements/{uid} from the database *with that token*: Firebase itself
// verifies the token's signature, and the database rules only let a user read their
// own entitlement. So a forged token, or someone else's uid, gets refused by Firebase.
// The database URL is public (already in index.html); an env var can override it.
const FIREBASE_DB_URL =
  process.env.FIREBASE_DB_URL || "https://mexican-train-24ffd-default-rtdb.firebaseio.com";

const MAX_IMAGE_BASE64_CHARS = 5_500_000; // ~4 MB image
const ALLOWED_MIME = ["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"];
const RATE_LIMIT_PER_HOUR = 30; // per user, per warm function instance (best effort)
const recentCalls = new Map(); // uid -> [timestamps]

function json(statusCode, body) {
  return { statusCode, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

// Reads the uid claimed by the token (not trusted on its own; see isPro).
function uidFromToken(idToken) {
  try {
    const payload = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8"));
    return typeof payload.user_id === "string" ? payload.user_id : payload.sub || null;
  } catch (e) {
    return null;
  }
}

async function isPro(uid, idToken) {
  const r = await fetch(
    `${FIREBASE_DB_URL}/entitlements/${encodeURIComponent(uid)}.json?auth=${encodeURIComponent(idToken)}`
  );
  if (!r.ok) return false;
  const data = await r.json();
  return data?.pro === true;
}

function rateLimited(uid) {
  const now = Date.now();
  const calls = (recentCalls.get(uid) || []).filter((t) => now - t < 3600_000);
  if (calls.length >= RATE_LIMIT_PER_HOUR) return true;
  calls.push(now);
  recentCalls.set(uid, calls);
  return false;
}

exports.handler = async function (event) {
  if (event.httpMethod !== "POST") {
    return json(405, { error: "Method not allowed" });
  }

  try {
    const authHeader = event.headers?.authorization || event.headers?.Authorization || "";
    const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!idToken) return json(401, { error: "Sign-in required" });

    const uid = uidFromToken(idToken);
    if (!uid || !/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return json(401, { error: "Sign-in expired, please refresh" });
    if (!(await isPro(uid, idToken))) return json(403, { error: "Camera AI is a Game Night+ feature" });
    if (rateLimited(uid)) return json(429, { error: "Too many photos, try again later" });

    if ((event.body || "").length > MAX_IMAGE_BASE64_CHARS + 1000) {
      return json(413, { error: "Photo too large" });
    }
    const { imageData, mimeType } = JSON.parse(event.body);
    if (typeof imageData !== "string" || !imageData || imageData.length > MAX_IMAGE_BASE64_CHARS) {
      return json(400, { error: "Missing or oversized photo" });
    }
    if (!ALLOWED_MIME.includes(String(mimeType).toLowerCase())) {
      return json(400, { error: "Unsupported image type" });
    }

    const apiKey = process.env.GEMINI_API_KEY;

    if (!apiKey) {
      return json(500, { error: "Missing API key" });
    }

    // --- Configuration ---
    // gemini-2.5-flash is closed to new users and was failing on production, so we
    // default to Google's current recommended Flash model. Set GEMINI_MODEL in Netlify
    // to switch models without a code change. If a model is retired (404), we fall back.
    const MODELS = [process.env.GEMINI_MODEL, "gemini-3.8-flash", "gemini-3.6-flash", "gemini-2.5-flash"]
      .filter((m, i, a) => m && a.indexOf(m) === i);
    const PASSES = 3;
    const apiUrl = (model) =>
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

    const prompt = `You are counting pips (dots) on domino tiles. Be precise — accuracy matters more than speed.

STEP-BY-STEP METHOD:
1. First, identify how many domino tiles are in the image. Each tile has a center dividing line separating a LEFT half from a RIGHT half.
2. For EACH tile, count the LEFT half and RIGHT half separately.
3. To count pips on a half:
   - Note the pip arrangement. Domino pips are arranged in a grid pattern.
   - Count ROW BY ROW from top to bottom. Write out how many pips are in each row.
   - Add the rows to get the half total.
4. Repeat for every half of every tile.
5. Sum all tile totals for the grand total.

IMPORTANT NOTES:
- These are Double-12 dominoes, so each half can have 0 to 12 pips.
- High-pip halves (9-12) have pips arranged in a rectangular grid: e.g., 12 pips = 4 columns × 3 rows, 10 pips = 2 columns × 5 rows or similar.
- All pips on a single half are the SAME color. Different halves may have different colors.
- Do NOT confuse the center dividing line with pips.
- Count slowly and carefully. Double-check any half where you count more than 8.

OUTPUT FORMAT (use exactly this, no other text before or after):
TILE 1: left=<number> right=<number> sum=<number>
TILE 2: left=<number> right=<number> sum=<number>
...
TOTAL: <number>`;

    const requestBody = {
      contents: [
        {
          parts: [
            {
              inline_data: {
                mime_type: mimeType,
                data: imageData,
              },
            },
            { text: prompt },
          ],
        },
      ],
      // Newer Gemini models "think" before answering and that counts toward the
      // output limit, so leave plenty of room. Gemini 3+ recommends default temperature.
      generationConfig: {
        maxOutputTokens: 8192,
      },
    };

    // --- Multi-pass consensus ---
    const callGemini = (model) =>
      fetch(apiUrl(model), {
        method: "POST",
        // Key in a header, not the URL, so it never shows up in logged URLs.
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(requestBody),
      }).then((r) => r.json());

    let model;
    let results = [];
    for (model of MODELS) {
      results = await Promise.all(Array.from({ length: PASSES }, () => callGemini(model)));
      // Only try the next model if this one doesn't exist (retired/renamed).
      const missing = results.every((r) => r?.error?.code === 404 || r?.error?.status === "NOT_FOUND");
      if (!missing) break;
      console.error(`Gemini model ${model} not found, trying next`);
    }

    const counts = [];
    const debugInfo = [];

    for (let i = 0; i < results.length; i++) {
      if (results[i]?.error) {
        // Gemini rejected the call (bad/expired key, quota, retired model...). Log it so it shows in Netlify function logs.
        console.error(`Gemini pass ${i + 1} error:`, JSON.stringify(results[i].error));
      }
      const parsed = parseGeminiResponse(results[i]);
      debugInfo.push({
        pass: i + 1,
        count: parsed.count,
        tiles: parsed.tiles,
        raw: parsed.raw,
      });
      if (parsed.count !== null) {
        counts.push(parsed.count);
      }
    }

    console.log("Pass results:", JSON.stringify(debugInfo, null, 2));

    if (counts.length === 0) {
      const gErr = results.find((r) => r?.error)?.error;
      // Short, key-free reason so a failed photo tells us what Google said.
      const reason = gErr ? `${gErr.status || gErr.code || "error"}: ${String(gErr.message || "").slice(0, 160)}` : "";
      return json(gErr ? 502 : 422, {
        error: gErr ? `Pip counter service unavailable (${reason})` : "Could not parse count from any pass",
      });
    }

    // Take the median
    counts.sort((a, b) => a - b);
    const median = counts[Math.floor(counts.length / 2)];

    console.log(`Counts: [${counts.join(", ")}] → median: ${median}`);

    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        count: median,
        passes: counts,
        model,
      }),
    };
  } catch (err) {
    console.error("analyze-pips error:", err);
    return {
      statusCode: 500,
      body: JSON.stringify({ error: "Server error" }),
    };
  }
};

/**
 * Extract the non-thinking text part from a Gemini response
 */
function extractText(data) {
  const parts = data?.candidates?.[0]?.content?.parts ?? [];
  const textPart = parts.filter((p) => p.text && !p.thought).pop();
  return textPart?.text?.trim() ?? "";
}

/**
 * Parse a Gemini response to extract the pip count.
 * Prefers recomputed per-tile sums over the model's stated TOTAL.
 */
function parseGeminiResponse(data) {
  const text = extractText(data);
  if (!text) return { count: null, tiles: [], raw: "" };

  // Parse per-tile lines
  const tilePattern =
    /TILE\s+\d+\s*:\s*left\s*=\s*(\d+)\s*,?\s*right\s*=\s*(\d+)\s*,?\s*sum\s*=\s*(\d+)/gi;
  const tiles = [];
  let recomputedTotal = 0;
  let match;

  while ((match = tilePattern.exec(text)) !== null) {
    const left = parseInt(match[1], 10);
    const right = parseInt(match[2], 10);
    const stated = parseInt(match[3], 10);
    // Always recompute — catches model arithmetic errors
    const computed = left + right;
    tiles.push({ left, right, stated, computed });
    recomputedTotal += computed;
  }

  if (tiles.length > 0) {
    return { count: recomputedTotal, tiles, raw: text };
  }

  // Fallback: TOTAL: N
  const totalMatch = text.match(/TOTAL[:\s]+(\d+)/i);
  if (totalMatch) {
    return {
      count: parseInt(totalMatch[1], 10),
      tiles: [],
      raw: text,
    };
  }

  // Last resort: last number in response
  const allNums = text.match(/\d+/g);
  if (allNums && allNums.length > 0) {
    return {
      count: parseInt(allNums[allNums.length - 1], 10),
      tiles: [],
      raw: text,
    };
  }

  return { count: null, tiles: [], raw: text };
}
