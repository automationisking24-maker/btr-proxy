import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import rateLimit from "express-rate-limit";

dotenv.config();

const app = express();
app.use(express.json({ limit: "2mb" }));

const PORT = process.env.PORT || 8787;

// ====== BASIC SECURITY (MVP) ======
// 1) Require a shared secret header from your extension
const EXTENSION_SHARED_SECRET = process.env.EXTENSION_SHARED_SECRET || "";

// 2) Optional: allow only specific origins (we keep it permissive for MVP,
//    because Chrome extension origin is chrome-extension://<id> and changes during dev)
app.use(cors({ origin: true, methods: ["POST", "GET", "OPTIONS"], allowedHeaders: ["Content-Type", "X-BTR-Secret"] }));

// 3) Rate limit to prevent spam costs
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 min
  max: 40, // 40 requests per 15 min per IP
  standardHeaders: true,
  legacyHeaders: false
});

app.use(limiter);

function requireSecret(req, res) {
  // If you forgot to set a secret on server, don’t block (but you SHOULD set it in production)
  if (!EXTENSION_SHARED_SECRET) return true;

  const got = req.header("X-BTR-Secret");
  if (!got || got !== EXTENSION_SHARED_SECRET) {
    res.status(401).json({ error: "Unauthorized" });
    return false;
  }
  return true;
}

if (!process.env.OPENAI_API_KEY) {
  console.error("Missing OPENAI_API_KEY in environment.");
  process.exit(1);
}

function clampReviews(reviews) {
  const joined = reviews.join("\n\n---\n\n");
  return joined.slice(0, 14000);
}

app.get("/health", (_req, res) => res.json({ ok: true }));

app.post("/analyze", async (req, res) => {
  try {
    if (!requireSecret(req, res)) return;

    const { hotelName, url, reviews } = req.body || {};
    if (!Array.isArray(reviews) || reviews.length === 0) {
      return res.status(400).json({ error: "No reviews provided." });
    }

    const reviewText = clampReviews(reviews);

    const system = `
You are BTR (Business Travel Ready). Analyze hotel review text specifically for business/work travel needs.
Focus ONLY on: Wi-Fi quality, noise/soundproofing, desk/workspace, power outlets/charging, lighting.
Return STRICT JSON only. No markdown. No extra text.

Scoring:
- Provide per-category score 0-100, where 50 is average.
- Overall score 0-100, weighted: wifi 30, noise 25, desk 20, outlets 15, lighting 10.
- Identify red flags (short bullets) that matter for working.
- Provide a plain-English verdict (1-2 sentences) that a busy traveler would trust.
- Provide snippets (direct quotes or near-quotes) grouped into: great, mid, sucks. Each snippet <= 160 chars.

JSON schema:
{
  "hotelName": string,
  "url": string,
  "overall_score": number,
  "verdict": string,
  "categories": [
    {"name":"Wi-Fi","score":number},
    {"name":"Noise","score":number},
    {"name":"Desk/Workspace","score":number},
    {"name":"Power Outlets","score":number},
    {"name":"Lighting","score":number}
  ],
  "red_flags": string[],
  "snippets": { "great": string[], "mid": string[], "sucks": string[] }
}
`.trim();

    const user = `
Hotel: ${hotelName || "Unknown"}
URL: ${url || "Unknown"}

Review text:
${reviewText}
`.trim();

    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${process.env.OPENAI_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: "gpt-4.1-mini",
        input: [
          { role: "system", content: system },
          { role: "user", content: user }
        ],
        temperature: 0.2
      })
    });

    if (!response.ok) {
      const text = await response.text().catch(() => "");
      return res.status(500).json({ error: `OpenAI error: ${response.status} ${text}` });
    }

    const data = await response.json();

    const outText =
      data?.output?.find(o => o.type === "message")?.content?.find(c => c.type === "output_text")?.text
      || "";

    let parsed;
    try {
      parsed = JSON.parse(outText);
    } catch {
      return res.status(500).json({ error: "Model did not return valid JSON.", raw: outText.slice(0, 2000) });
    }

    parsed.hotelName = parsed.hotelName || hotelName || "Hotel";
    parsed.url = parsed.url || url || "";

    res.json(parsed);
  } catch (e) {
    res.status(500).json({ error: e?.message || "Server error" });
  }
});

app.listen(PORT, () => console.log(`BTR proxy running on :${PORT}`));
