// Display only. All decisions (routing, context, storage) happen in the core.
const $ = id => document.getElementById(id);
const state = { conv: null, models: [], busy: null };

const ERRORS = {
  cancelled: "중지했습니다.",
  core_restarted: "코어가 다시 시작되어 응답이 끊겼습니다.",
  core_unavailable: "코어가 아직 준비되지 않았습니다.",
  context_too_long: "메시지가 모델의 컨텍스트 한도를 넘습니다.",
  text_too_long: "메시지가 너무 깁니다(최대 32,768자).",
  budget_exceeded: "지출 상한에 걸려 보내지 않았습니다.",
  no_model: "사용할 수 있는 모델이 없습니다.",
  provider_unreachable: "모델 서버에 연결하지 못했습니다.",
};
const errorText = e => ERRORS[e.code] ?? (e.code?.startsWith("provider_http_") ? `모델 서버 오류 (${e.code.slice(14)}) ${e.message ?? ""}` : `오류: ${e.code}`);

function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") n.className = v; else if (k.startsWith("on")) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v);
  }
  n.append(...children);
  return n;
}

async function api(path, opts) {
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.code ?? res.status), data);
  return data;
}

async function loadModels() {
  try {
    const d = await api("/api/models");
    state.models = d.models;
    $("status").textContent = d.ready ? `코어 준비됨 · 모델 ${d.models.length}개${d.restarts ? ` · 재시작 ${d.restarts}회` : ""}`
      : d.restarts > 2 ? "코어가 시작하지 못합니다. 앱을 켠 터미널의 오류를 확인하세요." : "코어 시작 중…";
    $("model-list").replaceChildren(...d.models.map(m =>
      el("label", {}, el("input", { type: "checkbox", value: m.id, onchange: limitPicks }), ` ${m.label}`)));
    syncPicker();
    if (!d.ready) setTimeout(loadModels, 1000);
  } catch { $("status").textContent = "셸에 연결하지 못했습니다."; setTimeout(loadModels, 2000); }
}

function limitPicks() {
  const boxes = [...$("model-list").querySelectorAll("input")];
  const n = boxes.filter(b => b.checked).length;
  for (const b of boxes) b.disabled = !b.checked && n >= 3;
  if (n) document.querySelector('input[name=mode][value=pick]').checked = true;
}
function syncPicker() {
  const auto = document.querySelector('input[name=mode][value=auto]').checked;
  if (auto) for (const b of $("model-list").querySelectorAll("input")) { b.checked = false; b.disabled = false; }
}
for (const r of document.querySelectorAll("input[name=mode]")) r.addEventListener("change", syncPicker);

function chosenModels() {
  if (document.querySelector('input[name=mode][value=auto]').checked) return ["auto"];
  return [...$("model-list").querySelectorAll("input:checked")].map(b => b.value);
}
const label = id => state.models.find(m => m.id === id)?.label ?? id;

async function loadConversations() {
  try {
    const d = await api("/api/conversations");
    $("conversations").replaceChildren(...d.conversations.map(c => el("li", {},
      el("button", { type: "button", class: "open", "aria-current": String(c.conv === state.conv), onclick: () => openConversation(c.conv) }, c.title || "(제목 없음)"),
      el("button", { type: "button", class: "delete", "aria-label": `${c.title} 삭제`, onclick: () => removeConversation(c.conv) }, "×"))));
  } catch { /* status line already reports connection problems */ }
}

async function openConversation(conv) {
  if (state.busy) return;
  const d = await api(`/api/conversations/${conv}`);
  state.conv = conv;
  const box = $("messages");
  box.replaceChildren();
  let group = null;
  for (const m of d.messages) {
    if (m.role === "user") { box.append(el("div", { class: "msg user" }, m.text)); group = null; continue; }
    if (!group) { group = el("div", { class: "answers" }); box.append(group); }
    group.append(answerBox(m.model, m.text + (m.partial ? "\n(중단됨)" : "")));
  }
  box.scrollTop = box.scrollHeight;
  loadConversations();
}

async function removeConversation(conv) {
  if (state.busy || !confirm("이 대화를 삭제할까요?")) return;
  await api(`/api/conversations/${conv}`, { method: "DELETE" }).catch(() => {});
  if (state.conv === conv) newChat();
  loadConversations();
}

function newChat() {
  if (state.busy) return;
  state.conv = null;
  $("messages").replaceChildren();
  loadConversations();
  $("input").focus();
}

function answerBox(model, text = "") {
  const body = el("div", { class: "msg body" }, text);
  const head = el("h3", {}, label(model));
  const box = el("div", { class: "answer" }, head, body);
  box.dataset.model = model;
  return box;
}

async function send(text, models) {
  const box = $("messages");
  box.append(el("div", { class: "msg user" }, text));
  const group = el("div", { class: "answers" });
  box.append(group);
  const boxes = new Map();
  const autoBox = models[0] === "auto" ? answerBox("auto", "모델 고르는 중…") : null;
  if (autoBox) group.append(autoBox);
  else for (const m of models) { const b = answerBox(m); boxes.set(m, b); group.append(b); }
  const boxFor = model => {
    if (!boxes.has(model) && autoBox) { boxes.set(model, autoBox); autoBox.querySelector(".body").textContent = ""; }
    return boxes.get(model);
  };

  const ctrl = new AbortController();
  state.busy = ctrl;
  $("stop").hidden = false;
  $("send").disabled = true;
  try {
    const res = await fetch("/api/chat", {
      method: "POST", headers: { "content-type": "application/json" }, signal: ctrl.signal,
      body: JSON.stringify({ conv: state.conv, models, text }),
    });
    if (!res.ok) {
      const e = await res.json().catch(() => ({ code: String(res.status) }));
      group.replaceChildren(el("div", { class: "answer error" }, el("div", { class: "msg body" }, errorText(e))));
      $("input").value ||= text; // refused as a whole: give the text back
      return;
    }
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const raw = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (!raw.startsWith("data: ")) continue;
        const m = JSON.parse(raw.slice(6));
        if (m.t === "accepted") { if (!state.conv) { state.conv = m.conv; loadConversations(); } }
        else if (m.t === "route") {
          const b = boxFor(m.model);
          b.dataset.model = m.model;
          b.querySelector("h3").replaceChildren(label(m.model), el("span", { class: "route" }, ` · 자동 선택 (${m.category})`));
        } else if (m.t === "delta") boxFor(m.model).querySelector(".body").append(m.text);
        else if (m.t === "error") {
          const b = (m.model && boxFor(m.model)) || autoBox || group.appendChild(answerBox("error"));
          b.classList.add("error");
          b.querySelector(".body").append((b.querySelector(".body").textContent ? "\n" : "") + errorText(m));
        }
        box.scrollTop = box.scrollHeight;
      }
    }
  } catch (e) {
    if (e.name !== "AbortError") group.append(el("div", { class: "answer error" }, el("div", { class: "msg body" }, "연결이 끊겼습니다.")));
  } finally {
    state.busy = null;
    $("stop").hidden = true;
    $("send").disabled = false;
    loadConversations();
  }
}

$("composer").addEventListener("submit", e => {
  e.preventDefault();
  const text = $("input").value.trim();
  const models = chosenModels();
  if (!text || state.busy) return;
  if (!models.length) { alert("모델을 하나 이상 고르세요."); return; }
  $("input").value = "";
  send(text, models);
});
$("input").addEventListener("keydown", e => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); $("composer").requestSubmit(); }
});
$("stop").addEventListener("click", () => state.busy?.abort());
$("new-chat").addEventListener("click", newChat);

loadModels();
loadConversations();
