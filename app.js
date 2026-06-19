// app.js — wires the UI to the GitHub indexer and the Anthropic chat stream.

import { parseRepo, buildIndex, GitHubError } from "./github.js";
import { streamChat, AnthropicError } from "./anthropic.js";
import { renderMarkdown } from "./markdown.js";

const LS = {
  anthropic: "repochat.anthropicKey",
  github: "repochat.githubToken",
  model: "repochat.model",
};
const DEFAULT_MODEL = "claude-opus-4-8";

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
  anthropicInput: $("anthropic-input"),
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
  settingsAnthropic: $("settings-anthropic"),
  settingsGithub: $("settings-github"),
  settingsModel: $("settings-model"),
  settingsSave: $("settings-save"),
  clearKeysBtn: $("clear-keys-btn"),
};

// ---- key storage helpers ----
const getKey = (k) => localStorage.getItem(k) || "";
const setKey = (k, v) => { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); };
const getModel = () => getKey(LS.model) || DEFAULT_MODEL;

function loadStoredKeysIntoSetup() {
  el.anthropicInput.value = getKey(LS.anthropic);
  el.githubInput.value = getKey(LS.github);
  el.modelSelect.value = getModel();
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
  const anthropicKey = el.anthropicInput.value.trim();
  const githubToken = el.githubInput.value.trim();
  const model = el.modelSelect.value;

  // persist keys/model as the user provides them
  setKey(LS.anthropic, anthropicKey);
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
  const apiKey = getKey(LS.anthropic);
  if (!apiKey) {
    addMessage("assistant", "**No Anthropic API key set.** Open **Settings** (top right) and paste your key to start chatting.");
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
    const full = await streamChat({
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
      const msg = e instanceof AnthropicError ? e.message : `Error: ${e.message || e}`;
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
function openSettings() {
  el.settingsAnthropic.value = getKey(LS.anthropic);
  el.settingsGithub.value = getKey(LS.github);
  el.settingsModel.value = getModel();
  el.settingsDialog.showModal();
}

function saveSettings() {
  setKey(LS.anthropic, el.settingsAnthropic.value.trim());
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

  el.settingsBtn.addEventListener("click", openSettings);
  el.settingsSave.addEventListener("click", saveSettings);
  el.settingsDialog.addEventListener("close", () => {
    // sync setup inputs if we're still on the setup screen
    if (!el.setupView.hidden) loadStoredKeysIntoSetup();
  });
  el.clearKeysBtn.addEventListener("click", () => {
    localStorage.removeItem(LS.anthropic);
    localStorage.removeItem(LS.github);
    el.settingsAnthropic.value = "";
    el.settingsGithub.value = "";
  });
}

init();
