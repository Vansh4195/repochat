// anthropic.js — talk to the Anthropic Messages API directly from the browser.
// BYO key: the key lives in localStorage and is sent only to api.anthropic.com,
// using the official browser-CORS opt-in header.

const ENDPOINT = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2023-06-01";

export class AnthropicError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "AnthropicError";
    this.status = status;
  }
}

function friendlyError(status, body) {
  const apiMsg = body?.error?.message;
  switch (status) {
    case 401:
      return "Invalid Anthropic API key. Check it in Settings.";
    case 403:
      return "Your Anthropic key lacks permission for this model.";
    case 404:
      return "Model not found. Pick a different model in Settings.";
    case 413:
      return "The repo context is too large for one request. Try a smaller repo.";
    case 429:
      return "Anthropic rate limit hit. Wait a moment and retry.";
    default:
      if (status >= 500) return "Anthropic service error. Retry in a moment.";
      return apiMsg ? `Anthropic API error: ${apiMsg}` : `Anthropic API error (${status}).`;
  }
}

/**
 * Stream a chat completion. Calls onText(deltaString) as text arrives.
 * Returns the full assembled text when the stream ends.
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
  if (!apiKey) throw new AnthropicError("No Anthropic API key set.", 0);

  const body = {
    model,
    max_tokens: 4096,
    system,
    messages,
    stream: true,
  };

  let res;
  try {
    res = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": API_VERSION,
        // Required to call the API from a browser origin.
        "anthropic-dangerous-direct-browser-access": "true",
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (e?.name === "AbortError") throw e;
    throw new AnthropicError("Network error reaching Anthropic. Check your connection.", 0);
  }

  if (!res.ok) {
    let parsed = null;
    try { parsed = await res.json(); } catch { /* non-JSON error body */ }
    throw new AnthropicError(friendlyError(res.status, parsed), res.status);
  }

  return await consumeSSE(res, onText);
}

// Parse the Anthropic SSE event stream, emitting text deltas as they arrive.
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

        if (evt.type === "content_block_delta" && evt.delta?.type === "text_delta") {
          full += evt.delta.text;
          onText?.(evt.delta.text);
        } else if (evt.type === "error") {
          throw new AnthropicError(evt.error?.message || "Streaming error from Anthropic.", 0);
        }
      }
    }
  }
  return full;
}
