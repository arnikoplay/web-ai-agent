const port = chrome.runtime.connect({ name: "popup" });

const taskInput = document.getElementById("taskInput");
const runBtn = document.getElementById("runBtn");
const stopBtn = document.getElementById("stopBtn");
const voiceBtn = document.getElementById("voiceBtn");
const voiceStatus = document.getElementById("voiceStatus");
const micSelect = document.getElementById("micSelect");
const refreshMicBtn = document.getElementById("refreshMicBtn");
const statusEl = document.getElementById("status");
const logEl = document.getElementById("log");
const planPanel = document.getElementById("planPanel");
const planGoal = document.getElementById("planGoal");
const planList = document.getElementById("planList");
const switchButtons = Array.from(document.querySelectorAll(".switcher-button"));
const views = {
  command: document.getElementById("commandView"),
  stats: document.getElementById("statsView")
};

let logs = [];
let recording = false;
let voiceRequestId = 0;
let voiceTimeout = null;
let voiceTicker = null;
let voiceStartedAt = 0;
let selectedMicrophoneId = "";
let microphoneDevices = [];

function send(message) {
  port.postMessage(message);
}

function addLocalLog(level, message) {
  logs.push({ level, message, at: new Date().toLocaleTimeString() });
  renderLogs();
}

function formatNumber(value) {
  return String(Number(value || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, " ");
}

function setView(name) {
  for (const button of switchButtons) {
    button.classList.toggle("active", button.dataset.view === name);
  }
  for (const [viewName, node] of Object.entries(views)) {
    node.classList.toggle("active", viewName === name);
  }
}

function renderLogs() {
  logEl.innerHTML = "";
  for (const line of logs.slice(-120)) {
    const div = document.createElement("div");
    div.className = `log-line ${line.level || "info"}`;
    const level = document.createElement("span");
    level.className = "level";
    level.textContent = `[${line.level || "info"}] `;
    div.appendChild(level);
    div.append(`${line.at || ""} ${line.message || ""}`);
    logEl.appendChild(div);
  }
  logEl.scrollTop = logEl.scrollHeight;
}

function renderPlan(plan) {
  if (!plan || !plan.current_step && !(plan.completed_steps || []).length && !(plan.remaining_steps || []).length) {
    planPanel.hidden = true;
    planList.innerHTML = "";
    return;
  }
  planPanel.hidden = false;
  planGoal.textContent = plan.goal || "Текущая задача";
  planList.innerHTML = "";
  const items = [
    ...(plan.completed_steps || []).map((item) => ({ ...item, status: "done" })),
    ...(plan.current_step ? [{ ...plan.current_step, status: "current" }] : []),
    ...(plan.remaining_steps || []).map((item) => ({ ...item, status: "pending" }))
  ];
  for (const item of items) {
    const row = document.createElement("li");
    row.className = `plan-item ${item.status}`;
    const copy = document.createElement("div");
    copy.className = "plan-item-copy";
    copy.textContent = item.objective || item.id || "Этап";
    row.appendChild(copy);
    if (item.status === "current" && Number(item.progress?.total) > 0) {
      const completed = Math.min(Number(item.progress.completed || 0), Number(item.progress.total));
      const total = Number(item.progress.total);
      const progress = document.createElement("div");
      progress.className = "plan-progress";
      progress.innerHTML = `
        <div class="plan-progress-label"><span>Прогресс</span><strong>${completed} / ${total}</strong></div>
        <div class="plan-progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${completed}">
          <span class="plan-progress-fill" style="width: ${Math.round((completed / total) * 100)}%"></span>
        </div>
      `;
      row.appendChild(progress);
    }
    planList.appendChild(row);
  }
}

function updateUsage(totals, lastUsage = {}, taskTotals = {}, usageByRole = {}) {
  document.getElementById("totalTokens").textContent = formatNumber(taskTotals.total_tokens);
  document.getElementById("promptTokens").textContent = formatNumber(taskTotals.prompt_tokens);
  document.getElementById("completionTokens").textContent = formatNumber(taskTotals.completion_tokens);
  document.getElementById("requestCount").textContent = formatNumber(taskTotals.requests);
  document.getElementById("lastTokens").textContent = formatNumber(lastUsage.total_tokens);
  document.getElementById("plannerTokens").textContent = formatNumber(usageByRole.planner?.total_tokens);
  document.getElementById("verifierTokens").textContent = formatNumber(usageByRole.verifier?.total_tokens);
  document.getElementById("executorTokens").textContent = formatNumber(usageByRole.executor?.total_tokens);
  document.getElementById("sessionTokens").textContent = formatNumber(totals.total_tokens);
  document.getElementById("lastPromptChars").textContent = formatNumber(lastUsage.prompt_chars);
  document.getElementById("lastRole").textContent = lastUsage.role || "—";
}

function selectedMicrophoneName() {
  if (!selectedMicrophoneId) return "Микрофон Windows по умолчанию";
  const device = microphoneDevices.find((item) => String(item.id) === String(selectedMicrophoneId));
  return device?.name || "Выбранный микрофон";
}

function renderMicrophones(devices, defaultDeviceId = "") {
  microphoneDevices = Array.isArray(devices) ? devices : [];
  const previous = selectedMicrophoneId;
  micSelect.innerHTML = "";

  const defaultOption = document.createElement("option");
  defaultOption.value = "";
  defaultOption.textContent = defaultDeviceId ? "Микрофон Windows по умолчанию" : "Системный микрофон";
  micSelect.appendChild(defaultOption);

  for (const device of microphoneDevices) {
    const option = document.createElement("option");
    option.value = String(device.id);
    option.textContent = `${device.default ? "По умолчанию: " : ""}${device.name}`;
    micSelect.appendChild(option);
  }

  const hasPrevious = !previous || microphoneDevices.some((device) => String(device.id) === String(previous));
  selectedMicrophoneId = hasPrevious ? previous : "";
  micSelect.value = selectedMicrophoneId;
  if (!recording) voiceStatus.textContent = `Используется: ${selectedMicrophoneName()}.`;
}

function loadMicrophones() {
  send({ type: "get_microphones" });
}

function runTask() {
  const task = taskInput.value.trim();
  if (!task) return;
  send({ type: "start_task", task });
}

function finishVoice() {
  recording = false;
  if (voiceTimeout) clearTimeout(voiceTimeout);
  if (voiceTicker) clearInterval(voiceTicker);
  voiceTimeout = null;
  voiceTicker = null;
  voiceBtn.classList.remove("recording");
  voiceBtn.querySelector("span").textContent = "Микрофон";
}

function startVoice() {
  if (recording) {
    if (voiceTicker) clearInterval(voiceTicker);
    voiceTicker = null;
    voiceBtn.querySelector("span").textContent = "Распознаю";
    send({ type: "stop_voice", requestId: String(voiceRequestId) });
    voiceStatus.textContent = "Запись остановлена. Распознаю команду.";
    return;
  }
  recording = true;
  voiceRequestId += 1;
  voiceStartedAt = Date.now();
  voiceBtn.classList.add("recording");
  voiceBtn.querySelector("span").textContent = "Стоп";
  addLocalLog("tool", "Микрофон пишет. Нажми «Стоп», чтобы закончить.");
  voiceStatus.textContent = `Микрофон пишет: ${selectedMicrophoneName()}. Нажми «Стоп», чтобы закончить.`;
  voiceTicker = setInterval(() => {
    if (!recording) return;
    const seconds = Math.max(1, Math.round((Date.now() - voiceStartedAt) / 1000));
    voiceStatus.textContent = `Запись ${seconds} сек. Нажми «Стоп», чтобы закончить.`;
  }, 1000);
  voiceTimeout = setTimeout(() => {
    if (!recording) return;
    send({ type: "cancel_voice", requestId: String(voiceRequestId) });
    finishVoice();
    voiceStatus.textContent = "Запись отменена: достигнут аварийный лимит 300 секунд.";
    addLocalLog("error", "Запись отменена: достигнут аварийный лимит 300 секунд.");
  }, 300000);
  send({ type: "record_voice", requestId: String(voiceRequestId), inputDevice: selectedMicrophoneId });
}

runBtn.addEventListener("click", runTask);
taskInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) runTask();
});
stopBtn.addEventListener("click", () => send({ type: "stop" }));
voiceBtn.addEventListener("click", startVoice);
refreshMicBtn.addEventListener("click", loadMicrophones);
micSelect.addEventListener("change", () => {
  selectedMicrophoneId = micSelect.value;
  chrome.storage.local.set({ microphoneDeviceId: selectedMicrophoneId });
  if (!recording) voiceStatus.textContent = `Используется: ${selectedMicrophoneName()}.`;
});
for (const button of switchButtons) {
  button.addEventListener("click", () => setView(button.dataset.view));
}

port.onMessage.addListener((message) => {
  if (message.type === "state") {
    statusEl.textContent = message.running ? "работает" : "готов";
    logs = message.logs || logs;
    updateUsage(message.totals || {}, message.lastUsage || {}, message.taskTotals || {}, message.usageByRole || {});
    renderPlan(message.activePlan || null);
    renderLogs();
  } else if (message.type === "log") {
    logs.push(message.line);
    if (recording && message.line?.level === "error") finishVoice();
    renderLogs();
  } else if (message.type === "usage") {
    updateUsage(message.totals || {}, message.lastUsage || {}, message.taskTotals || {}, message.usageByRole || {});
  } else if (message.type === "microphones") {
    if (message.error) {
      addLocalLog("error", `Не удалось получить микрофоны: ${message.error}`);
      return;
    }
    renderMicrophones(message.devices || [], message.defaultDeviceId || "");
  } else if (message.type === "voice_started") {
    if (String(message.requestId || "") !== String(voiceRequestId)) return;
    voiceBtn.classList.add("recording");
    voiceBtn.querySelector("span").textContent = "Стоп";
  } else if (message.type === "voice_text") {
    if (String(message.requestId || "") !== String(voiceRequestId)) return;
    finishVoice();
    const text = String(message.text || "").trim();
    if (!text) {
      voiceStatus.textContent = "Речь не распознана. Скажи команду громче или ближе к микрофону.";
      addLocalLog("warn", "Речь не распознана.");
      return;
    }
    taskInput.value = text;
    voiceStatus.textContent = `Распознано: ${text}`;
    addLocalLog("user", `> ${text}`);
    send({ type: "start_task", task: text });
  } else if (message.type === "voice_error") {
    if (String(message.requestId || "") !== String(voiceRequestId)) return;
    finishVoice();
    voiceStatus.textContent = `Ошибка микрофона: ${message.error || "native-host не смог записать звук"}`;
    addLocalLog("error", voiceStatus.textContent);
  }
});

chrome.storage.local.get(["microphoneDeviceId"], (items) => {
  selectedMicrophoneId = String(items.microphoneDeviceId || "");
  loadMicrophones();
});
send({ type: "get_state" });
