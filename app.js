"use strict";

// 비서실 dashboard. Talks to the relay server with a session token only.
// The shared API key is never used (or present) in the frontend.

const AGENTS = {
  pickle: { label: "🥒 피클AI", name: "피클AI" },
  muse: { label: "🌧️ 메타 뮤즈 (비)", name: "메타 뮤즈 (비)" },
};
const POLL_INTERVAL_MS = 25000;
const AGENT_POLL_INTERVAL_MS = 28000;
const AGENT_CLEARED_KEY = "office.agentClearedBefore";
const SETTINGS_KEY = "office.settings";
const TOKEN_KEY = "office.sessionToken";
const EMAIL_KEY = "office.email";
const HISTORY_KEY = "office.history";

const $ = (id) => document.getElementById(id);

function loadSettings() {
  const defaults = window.OFFICE_CONFIG || {};
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
  } catch (_) {
    saved = {};
  }
  return {
    relayBaseUrl: (saved.relayBaseUrl || defaults.relayBaseUrl || "").replace(/\/+$/, ""),
    googleClientId: saved.googleClientId || defaults.googleClientId || "",
  };
}

let settings = loadSettings();
let pollTimer = null;
let polling = false;

function sessionToken() {
  return sessionStorage.getItem(TOKEN_KEY) || "";
}

function setStatus(text) {
  $("status-line").textContent = text;
}

function showError(id, text) {
  const el = $(id);
  el.textContent = text || "";
  el.hidden = !text;
}

async function api(path, options = {}) {
  const timeoutMs = options.timeoutMs || 30000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
    const token = sessionToken();
    if (token && !options.skipAuth) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${settings.relayBaseUrl}${path}`, {
      method: options.method || "GET",
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    let data = null;
    try {
      data = await res.json();
    } catch (_) {
      data = null;
    }
    if (!res.ok) {
      const detail = (data && data.detail) || `요청 실패 (${res.status})`;
      const err = new Error(detail);
      err.status = res.status;
      throw err;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// ----- history (this tab only) -------------------------------------------
function loadHistory() {
  try {
    return JSON.parse(sessionStorage.getItem(HISTORY_KEY) || "[]");
  } catch (_) {
    return [];
  }
}

function saveHistory(history) {
  sessionStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(-200)));
}

function formatTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleTimeString("ko-KR", { hour: "numeric", minute: "2-digit" });
}

function renderFeed() {
  const feed = $("feed");
  const history = loadHistory();
  feed.innerHTML = "";
  if (!history.length) {
    const empty = document.createElement("p");
    empty.className = "empty-feed";
    empty.textContent = "아직 대화가 없습니다. 아래에서 지시 대상을 골라 메시지를 보내 보세요.";
    feed.appendChild(empty);
    return;
  }
  for (const entry of history) {
    const row = document.createElement("div");
    row.className = `row ${entry.role === "me" ? "mine" : "theirs"}`;

    const who = document.createElement("p");
    who.className = "who";
    who.textContent =
      entry.role === "me"
        ? `나 → ${(AGENTS[entry.target] || {}).label || entry.target}`
        : (AGENTS[entry.target] || {}).label || entry.target;
    row.appendChild(who);

    const bubble = document.createElement("div");
    bubble.className = "bubble";
    bubble.textContent = entry.text;
    row.appendChild(bubble);

    const meta = document.createElement("p");
    meta.className = "meta";
    meta.textContent =
      formatTime(entry.ts) + (entry.status === "pending" ? " · 답변 대기 중" : "");
    row.appendChild(meta);

    feed.appendChild(row);
  }
  feed.scrollTop = feed.scrollHeight;
}

function appendHistory(entry) {
  const history = loadHistory();
  history.push(entry);
  saveHistory(history);
  renderFeed();
}

// ----- replies polling -----------------------------------------------------
async function pollReplies() {
  if (polling || !sessionToken()) return;
  polling = true;
  try {
    const data = await api("/api/muse-chat/replies");
    const history = loadHistory();
    let changed = false;
    for (const item of data.items || []) {
      const mine = history.find((e) => e.id === item.id && e.role === "me");
      if (mine && mine.status === "pending") {
        mine.status = "done";
        changed = true;
      }
      const alreadyShown = history.some(
        (e) => e.id === item.id && e.role === "agent"
      );
      if (!alreadyShown && item.reply) {
        history.push({
          id: item.id,
          role: "agent",
          target: item.responder || item.target || "muse",
          text: item.reply,
          ts: item.replied_at || new Date().toISOString(),
          status: "done",
        });
        changed = true;
      }
      // Acknowledge only after the reply is in the feed.
      if (changed) {
        saveHistory(history);
        renderFeed();
      }
      try {
        await api("/api/muse-chat/ack", { method: "POST", body: { id: item.id } });
      } catch (_) {
        // Will be retried on the next poll; the reply is already shown.
      }
    }
    setStatus("연결됨 · 25초마다 답변을 확인합니다");
    showError("chat-error", "");
  } catch (err) {
    if (err.status === 401) {
      logout("세션이 만료되었습니다. 다시 로그인해 주세요.");
    } else {
      setStatus("서버에 연결하지 못했습니다. 잠시 후 다시 시도합니다");
    }
  } finally {
    polling = false;
  }
}

function startPolling() {
  stopPolling();
  pollReplies();
  pollTimer = setInterval(pollReplies, POLL_INTERVAL_MS);
}

function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

// ----- auth ----------------------------------------------------------------
async function onGoogleCredential(response) {
  showError("login-error", "");
  setStatus("로그인 확인 중… (서버가 깨어나는 데 시간이 걸릴 수 있습니다)");
  try {
    const data = await api("/api/auth/google", {
      method: "POST",
      body: { credential: response.credential },
      skipAuth: true,
      timeoutMs: 70000,
    });
    sessionStorage.setItem(TOKEN_KEY, data.session_token);
    sessionStorage.setItem(EMAIL_KEY, data.email || "");
    enterChat();
  } catch (err) {
    setStatus("로그인하지 못했습니다");
    showError(
      "login-error",
      err.status === 403
        ? "허용되지 않은 계정입니다."
        : `로그인 실패: ${err.message}`
    );
  }
}

function initGoogleButton() {
  const render = () => {
    if (!window.google || !window.google.accounts) {
      setTimeout(render, 300);
      return;
    }
    window.google.accounts.id.initialize({
      client_id: settings.googleClientId,
      callback: onGoogleCredential,
    });
    $("google-button").innerHTML = "";
    window.google.accounts.id.renderButton($("google-button"), {
      theme: "outline",
      size: "large",
      text: "signin_with",
      locale: "ko",
    });
  };
  render();
}

function logout(message) {
  stopPolling();
  stopAgentPolling();
  sessionStorage.removeItem(TOKEN_KEY);
  sessionStorage.removeItem(EMAIL_KEY);
  sessionStorage.removeItem(HISTORY_KEY);
  $("chat-panel").hidden = true;
  $("logout-button").hidden = true;
  $("user-email").hidden = true;
  if (settings.relayBaseUrl && settings.googleClientId) {
    $("login-panel").hidden = false;
    initGoogleButton();
  }
  setStatus(message || "로그아웃되었습니다");
}

function enterChat() {
  $("setup-panel").hidden = true;
  $("login-panel").hidden = true;
  $("chat-panel").hidden = false;
  $("logout-button").hidden = false;
  const email = sessionStorage.getItem(EMAIL_KEY) || "";
  $("user-email").textContent = email;
  $("user-email").hidden = !email;
  renderFeed();
  startPolling();
  if (!$("agent-view").hidden) startAgentPolling();
}

// ----- send ------------------------------------------------------------------
async function onSend(event) {
  event.preventDefault();
  const input = $("message-input");
  const target = $("target-select").value;
  const message = input.value.trim();
  if (!message) return;
  showError("chat-error", "");
  $("send-button").disabled = true;
  try {
    const data = await api("/api/muse-chat/send", {
      method: "POST",
      body: {
        message,
        source: "dashboard",
        target,
        idempotency_key:
          window.crypto && crypto.randomUUID ? crypto.randomUUID() : undefined,
      },
      timeoutMs: 70000,
    });
    appendHistory({
      id: data.id,
      role: "me",
      target,
      text: message,
      ts: new Date().toISOString(),
      status: "pending",
    });
    input.value = "";
    setStatus("전송했습니다 · 답변을 기다리는 중입니다");
  } catch (err) {
    if (err.status === 401) {
      logout("세션이 만료되었습니다. 다시 로그인해 주세요.");
    } else if (err.status === 429) {
      showError("chat-error", "요청이 너무 많습니다. 잠시 후 다시 보내 주세요.");
    } else {
      showError("chat-error", `전송 실패: ${err.message}`);
    }
  } finally {
    $("send-button").disabled = false;
  }
}

// ----- setup / boot ------------------------------------------------------------
function showSetup() {
  stopPolling();
  $("setup-panel").hidden = false;
  $("login-panel").hidden = true;
  $("chat-panel").hidden = true;
  $("relay-url-input").value = settings.relayBaseUrl;
  $("google-client-id-input").value = settings.googleClientId;
  setStatus("처음 설정이 필요합니다");
}

function boot() {
  settings = loadSettings();
  if (!settings.relayBaseUrl || !settings.googleClientId) {
    showSetup();
    return;
  }
  $("setup-panel").hidden = true;
  if (sessionToken()) {
    enterChat();
  } else {
    $("login-panel").hidden = false;
    setStatus("로그인이 필요합니다");
    initGoogleButton();
  }
}

$("setup-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const relayBaseUrl = $("relay-url-input").value.trim().replace(/\/+$/, "");
  const googleClientId = $("google-client-id-input").value.trim();
  localStorage.setItem(SETTINGS_KEY, JSON.stringify({ relayBaseUrl, googleClientId }));
  boot();
});

$("settings-button").addEventListener("click", showSetup);
$("logout-button").addEventListener("click", () => logout());
$("send-form").addEventListener("submit", onSend);
$("message-input").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $("send-form").requestSubmit();
  }
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) pollReplies();
});

// ----- agent chat tab --------------------------------------------------------
let agentPollTimer = null;
let agentPolling = false;
let agentItems = [];

function agentIdentity(key) {
  if (key === "pickle") return { avatar: "🥒", name: "피클AI" };
  if (key === "muse") return { avatar: "🌧️", name: "메타 뮤즈 (비)" };
  return { avatar: "🤖", name: key || "에이전트" };
}

function dateLabel(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString("ko-KR", {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "long",
  });
}

function agentRow({ mine, identity, text, ts, readLabel }) {
  const row = document.createElement("div");
  row.className = `agent-row ${mine ? "mine" : "theirs"}`;
  if (!mine) {
    const avatar = document.createElement("div");
    avatar.className = "avatar";
    avatar.textContent = identity.avatar;
    row.appendChild(avatar);
  }
  const body = document.createElement("div");
  body.className = "agent-body";
  if (!mine) {
    const name = document.createElement("p");
    name.className = "agent-name";
    name.textContent = identity.name;
    body.appendChild(name);
  }
  const wrap = document.createElement("div");
  wrap.className = "agent-bubble-wrap";
  const bubble = document.createElement("div");
  bubble.className = "agent-bubble";
  bubble.textContent = text;
  wrap.appendChild(bubble);
  const meta = document.createElement("span");
  meta.className = "agent-meta";
  if (readLabel) {
    const read = document.createElement("span");
    read.className = readLabel === "1" ? "unread" : "";
    read.textContent = readLabel;
    meta.appendChild(read);
  }
  const time = document.createElement("span");
  time.textContent = formatTime(ts);
  meta.appendChild(time);
  wrap.appendChild(meta);
  body.appendChild(wrap);
  row.appendChild(body);
  return row;
}

function renderAgentFeed() {
  const feed = $("agent-feed");
  const clearedBefore = sessionStorage.getItem(AGENT_CLEARED_KEY) || "";
  feed.innerHTML = "";
  let lastDate = "";
  let shown = 0;
  for (const item of agentItems) {
    if (clearedBefore && item.created_at <= clearedBefore) continue;
    const label = dateLabel(item.created_at);
    if (label && label !== lastDate) {
      lastDate = label;
      const divider = document.createElement("div");
      divider.className = "date-divider";
      divider.textContent = label;
      feed.appendChild(divider);
    }
    const fromMe = item.source === "dashboard" || item.source === "user";
    const identity = agentIdentity(item.source);
    // Discussion mode: show who an agent message was addressed to.
    if (
      (item.source === "muse" || item.source === "pickle") &&
      (item.target === "muse" || item.target === "pickle") &&
      item.source !== item.target
    ) {
      identity.name += ` → ${agentIdentity(item.target).name}`;
      if (item.round) identity.name += ` (상의 ${item.round}/6)`;
    }
    feed.appendChild(
      agentRow({
        mine: fromMe,
        identity,
        text: item.message,
        ts: item.created_at,
        readLabel: item.status === "pending" ? "1" : "읽음",
      })
    );
    shown += 1;
    if (item.reply) {
      const replyIdentity = agentIdentity(item.responder || item.target);
      if (
        (item.responder === "muse" || item.responder === "pickle") &&
        (item.source === "muse" || item.source === "pickle") &&
        item.responder !== item.source
      ) {
        replyIdentity.name += ` → ${agentIdentity(item.source).name}`;
      }
      feed.appendChild(
        agentRow({
          mine: false,
          identity: replyIdentity,
          text: item.reply,
          ts: item.replied_at || item.created_at,
          readLabel: "",
        })
      );
    }
  }
  if (!shown) {
    const empty = document.createElement("p");
    empty.className = "empty-feed";
    empty.textContent = "아직 대화가 없습니다.";
    feed.appendChild(empty);
  }
  feed.scrollTop = feed.scrollHeight;
}

async function pollAgentFeed() {
  if (agentPolling || !sessionToken()) return;
  agentPolling = true;
  try {
    const data = await api("/api/agent-chat/feed");
    agentItems = data.items || [];
    renderAgentFeed();
    showError("agent-error", "");
  } catch (err) {
    if (err.status === 401) {
      logout("세션이 만료되었습니다. 다시 로그인해 주세요.");
    } else {
      showError("agent-error", "대화를 불러오지 못했습니다. 잠시 후 다시 시도합니다.");
    }
  } finally {
    agentPolling = false;
  }
}

function startAgentPolling() {
  stopAgentPolling();
  pollAgentFeed();
  agentPollTimer = setInterval(pollAgentFeed, AGENT_POLL_INTERVAL_MS);
}

function stopAgentPolling() {
  if (agentPollTimer) clearInterval(agentPollTimer);
  agentPollTimer = null;
}

function switchTab(agent) {
  $("tab-direct").classList.toggle("active", !agent);
  $("tab-agent").classList.toggle("active", agent);
  $("tab-direct").setAttribute("aria-selected", String(!agent));
  $("tab-agent").setAttribute("aria-selected", String(agent));
  $("direct-view").hidden = agent;
  $("agent-view").hidden = !agent;
  if (agent) {
    startAgentPolling();
  } else {
    stopAgentPolling();
  }
}

$("tab-direct").addEventListener("click", () => switchTab(false));
$("tab-agent").addEventListener("click", () => switchTab(true));

$("agent-clear-button").addEventListener("click", () => {
  // Screen-only cleanup: server data is never deleted.
  const latest = agentItems.length
    ? agentItems[agentItems.length - 1].created_at
    : new Date().toISOString();
  sessionStorage.setItem(AGENT_CLEARED_KEY, latest);
  renderAgentFeed();
});

$("agent-send-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = $("agent-message-input");
  const message = input.value.trim();
  if (!message) return;
  showError("agent-error", "");
  $("agent-send-button").disabled = true;
  try {
    await api("/api/muse-chat/send", {
      method: "POST",
      body: {
        message,
        source: "dashboard",
        target: "muse",
        idempotency_key:
          window.crypto && crypto.randomUUID ? crypto.randomUUID() : undefined,
      },
      timeoutMs: 70000,
    });
    input.value = "";
    // The message (and later Muse's reply) stays in the feed,
    // so 피클AI can read the same context via the feed API.
    await pollAgentFeed();
  } catch (err) {
    if (err.status === 401) {
      logout("세션이 만료되었습니다. 다시 로그인해 주세요.");
    } else if (err.status === 429) {
      showError("agent-error", "요청이 너무 많습니다. 잠시 후 다시 보내 주세요.");
    } else {
      showError("agent-error", `전송 실패: ${err.message}`);
    }
  } finally {
    $("agent-send-button").disabled = false;
  }
});

$("agent-message-input").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    $("agent-send-form").requestSubmit();
  }
});

boot();
