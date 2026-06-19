// gemini.js — talk to Google Gemini from the browser via its OpenAI-compatible
// Chat Completions endpoint. Free on the AI Studio tier.
//
// BYO key: the key lives in localStorage and is sent only to
// generativelanguage.googleapis.com, as an `Authorization: Bearer` header.
//
// This module mirrors anthropic.js's streamChat() signature so the app can swap
// providers without changing its calling code. Anthropic puts the repo context
// in a top-level `system` field; the OpenAI-compatible shape has no such field,
// so we fold `system` into a leading {role:"system"} message.
//
// CORS: the Gemini OpenAI-compatible endpoint returns permissive CORS headers
// (Access-Control-Allow-Origin reflects the request Origin, allows the
// Authorization + Content-Type headers and POST), so this works from the page.
// The Node test in tests/e2e.mjs is the guaranteed-free path regardless.

const ENDPOINT =
  "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions";

export class GeminiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "GeminiError";
    this.status = status;
  }
}

function friendlyError(status, body) {
  // The OpenAI-compatible endpoint usually returns {error:{message}}, but some
  // upstream errors arrive as a bare array [{error:{...}}].
  const node = Array.isArray(body) ? body[0] : body;
  const apiMsg = node?.error?.message;
  switch (status) {
    case 400:
      return apiMsg
        ? `Gemini rejected the request: ${apiMsg}`
        : "Gemini rejected the request. Check your API key in Settings.";
    case 401:
    case 403:
      return "Invalid Gemini API key. Get a free key at aistudio.google.com and set it in Settings.";
    case 404:
      return "Gemini model not found. Pick a different model in Settings.";
    case 429:
      return "Gemini rate limit hit (free tier). Wait a moment and retry.";
    default:
      if (status >= 500) return "Gemini service error. Retry in a moment.";
      return apiMsg ? `Gemini API error: ${apiMsg}` : `Gemini API error (${status}).`;
  }
}

/**
 * Stream a chat completion from Gemini. Same shape as anthropic.streamChat:
 * calls onText(deltaString) as text arrives, returns the full assembled text.
 *
 * @param {object} opts
 * @param {string} opts.apiKey
 * @param {string} opts.model
 * @param {string} opts.system           system prompt (repo context lives here)
 * @param {Array}  opts.messages         [{role, content}]
 * @param {function} opts.onText
 * @param {AbortSignal} [opts.signal]
 */
export async function streamChat({ apiKey, model, system, messages, onText, signal }) {
  if (!apiKey) throw new GeminiError("No Gemini API key set.", 0);

  // Fold the system prompt into a leading system message (OpenAI shape).
  const fullMessages = system
    ? [{ role: "system", content: system }, ...messages]
    : messages;

  const body = {
    model,
    max_tokens: 4096,
    messages: fullMessages,
    stream: true,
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
      signal,
    });
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    throw new GeminiError(
      "Network error reaching Gemini (this endpoint may be CORS-limited in some browsers — the Node test in tests/e2e.mjs is the reliable free path).",
      0
    );
  }

  if (!res.ok) {
    let parsed = null;
    try { parsed = await res.json(); } catch { /* non-JSON error body */ }
    throw new GeminiError(friendlyError(res.status, parsed), res.status);
  }

  return await consumeSSE(res, onText);
}

// Parse the OpenAI-style SSE stream, emitting `choices[0].delta.content` text.
async function consumeSSE(res, onText) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let full = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    // SSE events are separated by a blank line.
    let idx;
    while ((idx = buffer.indexOf("\n\n")) !== -1) {
      const rawEvent = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);

      for (const line of rawEvent.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;

        let evt;
        try { evt = JSON.parse(payload); } catch { continue; }

        const delta = evt?.choices?.[0]?.delta?.content;
        if (typeof delta === "string" && delta.length) {
          full += delta;
          onText?.(delta);
        }
        const err = evt?.error;
        if (err) throw new GeminiError(err.message || "Streaming error from Gemini.", 0);
      }
    }
  }
  return full;
}
