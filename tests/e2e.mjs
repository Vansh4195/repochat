// tests/e2e.mjs — free end-to-end check against a real LLM via Google Gemini.
//
// RepoChat normally streams chat from Anthropic. This test exercises the SAME
// request/parse logic (a chat-completions POST with a messages array, then
// pulling the assistant text out of the JSON) but points it at Google Gemini's
// OpenAI-compatible endpoint, which is free on the AI Studio tier. Because it
// runs in Node (no browser), there is no CORS involved — it proves the request
// shape and response parsing work against a real model for ~zero cost.
//
// Run:
//   GEMINI_API_KEY=... node tests/e2e.mjs
//   # or: npm run test:e2e
//
// Get a free key at https://aistudio.google.com/apikey
//
// If GEMINI_API_KEY is unset the test prints SKIP and exits 0 (so CI without a
// key is not a hard failure). On a real call it prints PASS / FAIL and exits
// non-zero on failure.

const ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";
const MODEL = "gemini-2.0-flash";

const apiKey = process.env.GEMINI_API_KEY;

if (!apiKey) {
  console.log(
    "SKIP: GEMINI_API_KEY is not set. Get a free key at " +
      "https://aistudio.google.com/apikey then re-run: " +
      "GEMINI_API_KEY=... node tests/e2e.mjs"
  );
  process.exit(0);
}

function fail(reason) {
  console.log(`FAIL: ${reason}`);
  process.exit(1);
}

// Same shape the app sends (an OpenAI-style chat request: model + messages +
// a small max_tokens). Tokens are kept tiny so a run costs essentially nothing.
const body = {
  model: MODEL,
  messages: [{ role: "user", content: "Reply with the single word: OK" }],
  max_tokens: 20,
};

let res;
try {
  res = await fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(body),
  });
} catch (e) {
  fail(`network error reaching Gemini: ${e?.message || e}`);
}

if (!res.ok) {
  let detail = "";
  try {
    const errBody = await res.json();
    detail = errBody?.error?.message || JSON.stringify(errBody);
  } catch {
    detail = await res.text().catch(() => "");
  }
  fail(`HTTP ${res.status} from Gemini — ${detail || "no error body"}`);
}

let data;
try {
  data = await res.json();
} catch (e) {
  fail(`response was not valid JSON: ${e?.message || e}`);
}

// Parse the assistant text exactly like an OpenAI-compatible client would.
const text = data?.choices?.[0]?.message?.content;

if (typeof text !== "string" || text.trim().length === 0) {
  fail(
    "response parsed but contained no assistant text " +
      `(choices=${JSON.stringify(data?.choices)})`
  );
}

console.log(`Model replied: ${JSON.stringify(text.trim())}`);
console.log("PASS");
process.exit(0);
