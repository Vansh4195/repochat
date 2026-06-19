// app.js — wires the UI to the GitHub indexer and the Anthropic chat stream.

import { parseRepo, buildIndex, GitHubError } from "./github.js";
import { streamChat as anthropicStreamChat, AnthropicError } from "./anthropic.js";
import { streamChat as geminiStreamChat, GeminiError } from "./gemini.js";
import { renderMarkdown } from "./markdown.js";

const LS = {
  anthropic: "repochat.anthropicKey",
  gemini: "repochat.geminiKey",
  github: "repochat.githubToken",
  model: "repochat.model",
  provider: "repochat.provider",
};

// Provider registry. Each provider knows its key storage slot, its stream
// function, the default model, and the error type that carries a friendly
// message. Anthropic is the default; "Gemini (free)" uses Google's
// OpenAI-compatible endpoint and is free on the AI Studio tier.
const PROVIDERS = {
  anthropic: {
    label: "Anthropic",
    keySlot: LS.anthropic,
    streamChat: anthropicStreamChat,
    ErrorType: AnthropicError,
    defaultModel: "claude-opus-4-8",
    noKeyMessage:
      "**No Anthropic API key set.** Open **Settings** (top right) and paste your key to start chatting.",
  },
  gemini: {
    label: "Gemini (free)",
    keySlot: LS.gemini,
    streamChat: geminiStreamChat,
    ErrorType: GeminiError,
    defaultModel: "gemini-2.0-flash",
    noKeyMessage:
      "**No Gemini API key set.** Open **Settings** (top right) and paste a free key from " +
      "[aistudio.google.com](https://aistudio.google.com/apikey) to start chatting.",
  },
};
const DEFAULT_PROVIDER = "anthropic";

// Which models each provider offers. Source of truth for the model <select>s.
const MODEL_OPTIONS = {
  anthropic: [
    { value: "claude-opus-4-8", label: "Claude Opus 4.8 (most capable)" },
    { value: "claude-sonnet-4-6", label: "Claude Sonnet 4.6 (faster)" },
    { value: "claude-haiku-4-5", label: "Claude Haiku 4.5 (cheapest)" },
  ],
  gemini: [
    { value: "gemini-2.0-flash", label: "Gemini 2.0 Flash (free)" },
  ],
};

const getProviderId = () => {
  const p = getKey(LS.provider);
  return PROVIDERS[p] ? p : DEFAULT_PROVIDER;
};
const getProvider = () => PROVIDERS[getProviderId()];

// ---- app state ----
const state = {
  index: null,        // { meta, files, ... } from buildIndex
  history: [],        // [{role, content}] sent to the model
  context: "",        // cached repo context string for the system prompt
  streaming: false,
  abort: null,
};

// ---- element refs ----
const $ = (id) => document.getElementById(id);
const el = {
  setupView: $("setup-view"),
  chatView: $("chat-view"),
  loadForm: $("load-form"),
  repoInput: $("repo-input"),
  providerSelect: $("provider-select"),
  anthropicInput: $("anthropic-input"),
  geminiInput: $("gemini-input"),
  geminiField: $("gemini-field"),
  anthropicField: $("anthropic-field"),
  githubInput: $("github-input"),
  modelSelect: $("model-select"),
  loadBtn: $("load-btn"),
  setupStatus: $("setup-status"),
  repoBadge: $("repo-badge"),
  // chat
  repoTitle: $("repo-title"),
  repoLink: $("repo-link"),
  repoDesc: $("repo-desc"),
  metaFiles: $("meta-files"),
  metaSize: $("meta-size"),
  metaBranch: $("meta-branch"),
  fileList: $("file-list"),
  overviewBtn: $("overview-btn"),
  newRepoBtn: $("new-repo-btn"),
  messages: $("messages"),
  chatForm: $("chat-form"),
  chatInput: $("chat-input"),
  sendBtn: $("send-btn"),
  // settings
  settingsBtn: $("settings-btn"),
  settingsDialog: $("settings-dialog"),
  settingsProvider: $("settings-provider"),
  settingsAnthropic: $("settings-anthropic"),
  settingsGemini: $("settings-gemini"),
  settingsAnthropicField: $("settings-anthropic-field"),
  settingsGeminiField: $("settings-gemini-field"),
  settingsGithub: $("settings-github"),
  settingsModel: $("settings-model"),
  settingsSave: $("settings-save"),
  clearKeysBtn: $("clear-keys-btn"),
};

// ---- key storage helpers ----
const getKey = (k) => localStorage.getItem(k) || "";
const setKey = (k, v) => { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); };

// The stored model may belong to a different provider (e.g. a Claude id while
// the active provider is Gemini). Only honour it if it's valid for the current
// provider; otherwise fall back to that provider's default model.
function getModel() {
  const provider = getProvider();
  const stored = getKey(LS.model);
  if (stored && modelsForProvider(getProviderId()).includes(stored)) return stored;
  return provider.defaultModel;
}

function modelsForProvider(providerId) {
  return MODEL_OPTIONS[providerId].map((o) => o.value);
}

// Toggle which <optgroup> in a model <select> is enabled/visible, and select a
// valid model for the active provider.
function syncModelSelect(selectEl, providerId) {
  const valid = modelsForProvider(providerId);
  selectEl.querySelectorAll("optgroup").forEach((g) => {
    const on = g.dataset.provider === providerId;
    g.hidden = !on;
    g.disabled = !on;
    g.querySelectorAll("option").forEach((o) => { o.hidden = !on; o.disabled = !on; });
  });
  const stored = getKey(LS.model);
  selectEl.value = valid.includes(stored) ? stored : PROVIDERS[providerId].defaultModel;
}

// Show only the key field for the active provider on the setup screen.
function syncSetupProviderUI(providerId) {
  el.anthropicField.hidden = providerId !== "anthropic";
  el.geminiField.hidden = providerId !== "gemini";
  syncModelSelect(el.modelSelect, providerId);
}

function loadStoredKeysIntoSetup() {
  const providerId = getProviderId();
  el.providerSelect.value = providerId;
  el.anthropicInput.value = getKey(LS.anthropic);
  el.geminiInput.value = getKey(LS.gemini);
  el.githubInput.value = getKey(LS.github);
  syncSetupProviderUI(providerId);
}

// ---- helpers ----
function bytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function setStatus(msg, isError = false) {
  el.setupStatus.textContent = msg;
  el.setupStatus.classList.toggle("error", isError);
}

// Build the repo context that gets pinned into the system prompt.
function buildContext(index) {
  const { meta, files, truncatedTree, skippedForBudget, totalFilesInRepo } = index;
  const header = [
    `Repository: ${meta.fullName}`,
    meta.description && `Description: ${meta.description}`,
    `Default branch: ${meta.defaultBranch}`,
    meta.language && `Primary language: ${meta.language}`,
    `Indexed ${files.length} of ${totalFilesInRepo} source files` +
      (skippedForBudget ? ` (${skippedForBudget} omitted to fit the context budget)` : "") +
      (truncatedTree ? " — the repo tree was large and may be partially listed." : "") +
      ".",
  ].filter(Boolean).join("\n");

  const tree = "File index:\n" + files.map((f) => `  ${f.path} (${bytes(f.size)})`).join("\n");

  const bodies = files
    .map((f) => `===== FILE: ${f.path} =====\n${f.content}`)
    .join("\n\n");

  return `${header}\n\n${tree}\n\n--- FILE CONTENTS ---\n\n${bodies}`;
}

const SYSTEM_INSTRUCTIONS = `You are RepoChat, an expert software engineer helping a user understand a GitHub repository.

You are given the repository's metadata, a file index, and the contents of the most relevant files (large files, binaries, lockfiles, and vendored dependencies are omitted to fit the context). Answer questions strictly about THIS repository using only the provided material plus general programming knowledge.

Rules:
- Cite the files you draw from. Reference them inline as code spans, e.g. \`src/index.js\`, so the user can find them.
- If a question depends on a file that wasn't indexed, say so plainly and reason from what IS available rather than inventing contents.
- Be concrete and concise. Prefer short paragraphs, bullet lists, and small code excerpts over long prose.
- When asked for an architecture overview, describe the entry points, the main modules and how they relate, the data/control flow, key dependencies, and how to run or build the project.
- Use Markdown. Use fenced code blocks for code.

The repository context follows.`;

function systemPrompt() {
  return `${SYSTEM_INSTRUCTIONS}\n\n${state.context}`;
}

// ---- rendering messages ----
function addMessage(role, text = "") {
  const wrap = document.createElement("div");
  wrap.className = `msg ${role}`;

  const label = document.createElement("div");
  label.className = "msg-role";
  label.textContent = role === "user" ? "You" : "RepoChat";

  const body = document.createElement("div");
  body.className = "msg-body";
  if (role === "user") {
    body.textContent = text; // user text is plain
  } else {
    body.innerHTML = text ? renderMarkdown(text) : "";
  }

  wrap.appendChild(label);
  wrap.appendChild(body);
  el.messages.appendChild(wrap);
  scrollToBottom();
  return body;
}

function showTyping(body) {
  body.innerHTML = '<div class="typing"><span></span><span></span><span></span></div>';
}

function scrollToBottom() {
  el.messages.scrollTop = el.messages.scrollHeight;
}

function clearMessages() {
  el.messages.innerHTML = "";
}

function showEmptyState() {
  clearMessages();
  const div = document.createElement("div");
  div.className = "empty-state";
  div.innerHTML =
    "Ask anything about this repository — for example: " +
    "<strong>“What does this project do?”</strong>, " +
    "<strong>“Where is the HTTP server set up?”</strong>, or " +
    "<strong>“How do I run the tests?”</strong> " +
    "Or hit <strong>Explain the architecture</strong> for a guided overview.";
  el.messages.appendChild(div);
}

// ---- load repo flow ----
async function handleLoad(repoString) {
  const providerId = el.providerSelect.value;
  const anthropicKey = el.anthropicInput.value.trim();
  const geminiKey = el.geminiInput.value.trim();
  const githubToken = el.githubInput.value.trim();
  const model = el.modelSelect.value;

  // persist provider/keys/model as the user provides them
  setKey(LS.provider, providerId);
  setKey(LS.anthropic, anthropicKey);
  setKey(LS.gemini, geminiKey);
  setKey(LS.github, githubToken);
  setKey(LS.model, model);

  const parsed = parseRepo(repoString);
  if (!parsed) {
    setStatus("Couldn't parse that. Use a github.com URL or owner/repo.", true);
    return;
  }

  el.loadBtn.disabled = true;
  setStatus("Loading…");

  try {
    const index = await buildIndex(parsed.owner, parsed.repo, githubToken, (m) => setStatus(m));
    if (index.files.length === 0) {
      setStatus("No readable source files found in this repo.", true);
      el.loadBtn.disabled = false;
      return;
    }
    state.index = index;
    state.context = buildContext(index);
    state.history = [];
    enterChatView();
    setStatus("");
  } catch (e) {
    const msg = e instanceof GitHubError ? e.message : `Failed to load repo: ${e.message || e}`;
    setStatus(msg, true);
  } finally {
    el.loadBtn.disabled = false;
  }
}

function enterChatView() {
  const { meta, files, totalBytes } = state.index;
  el.repoTitle.textContent = meta.fullName;
  el.repoLink.href = meta.htmlUrl;
  el.repoDesc.textContent = meta.description || "No description.";
  el.metaFiles.textContent = String(files.length);
  el.metaSize.textContent = bytes(totalBytes);
  el.metaBranch.textContent = meta.defaultBranch;

  el.fileList.innerHTML = "";
  for (const f of files) {
    const li = document.createElement("li");
    li.textContent = f.path;
    li.title = `${f.path} — ${bytes(f.size)}`;
    el.fileList.appendChild(li);
  }

  el.repoBadge.textContent = meta.fullName;
  el.repoBadge.hidden = false;

  el.setupView.hidden = true;
  el.chatView.hidden = false;
  showEmptyState();
  el.chatInput.focus();
}

function exitChatView() {
  if (state.abort) { state.abort.abort(); state.abort = null; }
  state.index = null;
  state.history = [];
  state.context = "";
  el.chatView.hidden = true;
  el.setupView.hidden = false;
  el.repoBadge.hidden = true;
  loadStoredKeysIntoSetup();
  setStatus("");
}

// ---- chat flow ----
async function ask(question) {
  if (state.streaming) return;
  const provider = getProvider();
  const apiKey = getKey(provider.keySlot);
  if (!apiKey) {
    addMessage("assistant", provider.noKeyMessage);
    return;
  }

  // first real message replaces the empty state
  if (state.history.length === 0) clearMessages();

  addMessage("user", question);
  state.history.push({ role: "user", content: question });

  const body = addMessage("assistant", "");
  showTyping(body);

  state.streaming = true;
  setSendEnabled(false);
  state.abort = new AbortController();

  let acc = "";
  let firstChunk = true;

  try {
    const full = await provider.streamChat({
      apiKey,
      model: getModel(),
      system: systemPrompt(),
      messages: state.history,
      signal: state.abort.signal,
      onText: (delta) => {
        if (firstChunk) { body.innerHTML = ""; firstChunk = false; }
        acc += delta;
        body.innerHTML = renderMarkdown(acc);
        scrollToBottom();
      },
    });
    state.history.push({ role: "assistant", content: full });
    if (!full.trim()) body.innerHTML = renderMarkdown("_(empty response)_");
  } catch (e) {
    if (e?.name === "AbortError") {
      body.innerHTML = renderMarkdown(acc + "\n\n_(stopped)_");
      // drop the unfinished turn so history stays valid
      state.history.pop();
    } else {
      const msg = e instanceof provider.ErrorType ? e.message : `Error: ${e.message || e}`;
      body.innerHTML = `<p class="status error">${msg.replace(/</g, "&lt;")}</p>`;
      state.history.pop(); // remove the user turn we couldn't answer
    }
  } finally {
    state.streaming = false;
    state.abort = null;
    setSendEnabled(true);
    el.chatInput.focus();
  }
}

function setSendEnabled(enabled) {
  el.sendBtn.disabled = !enabled;
  el.overviewBtn.disabled = !enabled;
}

// ---- settings ----
function syncSettingsProviderUI(providerId) {
  el.settingsAnthropicField.hidden = providerId !== "anthropic";
  el.settingsGeminiField.hidden = providerId !== "gemini";
  syncModelSelect(el.settingsModel, providerId);
}

function openSettings() {
  const providerId = getProviderId();
  el.settingsProvider.value = providerId;
  el.settingsAnthropic.value = getKey(LS.anthropic);
  el.settingsGemini.value = getKey(LS.gemini);
  el.settingsGithub.value = getKey(LS.github);
  syncSettingsProviderUI(providerId);
  el.settingsDialog.showModal();
}

function saveSettings() {
  setKey(LS.provider, el.settingsProvider.value);
  setKey(LS.anthropic, el.settingsAnthropic.value.trim());
  setKey(LS.gemini, el.settingsGemini.value.trim());
  setKey(LS.github, el.settingsGithub.value.trim());
  setKey(LS.model, el.settingsModel.value);
}

// ---- textarea auto-grow ----
function autoGrow() {
  el.chatInput.style.height = "auto";
  el.chatInput.style.height = Math.min(el.chatInput.scrollHeight, 200) + "px";
}

// ---- event wiring ----
function init() {
  loadStoredKeysIntoSetup();

  el.loadForm.addEventListener("submit", (e) => {
    e.preventDefault();
    handleLoad(el.repoInput.value);
  });

  document.querySelectorAll(".chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      el.repoInput.value = chip.dataset.repo;
      handleLoad(chip.dataset.repo);
    });
  });

  el.chatForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const q = el.chatInput.value.trim();
    if (!q) return;
    el.chatInput.value = "";
    autoGrow();
    ask(q);
  });

  el.chatInput.addEventListener("input", autoGrow);
  el.chatInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      el.chatForm.requestSubmit();
    }
  });

  el.overviewBtn.addEventListener("click", () => {
    ask("Give me a clear overview of this repository's architecture: what it does, the entry points, the main modules and how they fit together, the key dependencies, and how to run or build it. Cite the files you reference.");
  });

  el.newRepoBtn.addEventListener("click", exitChatView);

  // Switching provider toggles which key field + model list is shown.
  el.providerSelect.addEventListener("change", () => {
    setKey(LS.provider, el.providerSelect.value);
    syncSetupProviderUI(el.providerSelect.value);
  });
  el.settingsProvider.addEventListener("change", () => {
    syncSettingsProviderUI(el.settingsProvider.value);
  });

  el.settingsBtn.addEventListener("click", openSettings);
  el.settingsSave.addEventListener("click", saveSettings);
  el.settingsDialog.addEventListener("close", () => {
    // sync setup inputs if we're still on the setup screen
    if (!el.setupView.hidden) loadStoredKeysIntoSetup();
  });
  el.clearKeysBtn.addEventListener("click", () => {
    localStorage.removeItem(LS.anthropic);
    localStorage.removeItem(LS.gemini);
    localStorage.removeItem(LS.github);
    el.settingsAnthropic.value = "";
    el.settingsGemini.value = "";
    el.settingsGithub.value = "";
  });
}

init();
