importScripts("agent_core.js");

const HOST_NAME = "com.web_ai_agent.host";
const MAX_STEPS = 100;
const MAX_SAME_ERRORS = 2;
const MAX_STEP_RECOVERIES = 2;
const VOICE_NATIVE_TIMEOUT_MS = 300000;

let nativePort = null;
let nextNativeId = 1;
let nativePending = new Map();
let popupPorts = new Set();
let overlayPorts = new Set();
let running = false;
let stopRequested = false;
function emptyUsageTotals() {
  return {
    requests: 0,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    prompt_chars: 0,
    cached_tokens: 0,
    cost_rub: 0
  };
}

function emptyUsageByRole() {
  return {
    planner: emptyUsageTotals(),
    verifier: emptyUsageTotals(),
    executor: emptyUsageTotals()
  };
}

let totals = emptyUsageTotals();
let taskTotals = emptyUsageTotals();
let usageByRole = emptyUsageByRole();
let lastUsage = { ...emptyUsageTotals(), role: "" };
let logs = [];
let activeVoiceRequestId = null;
let activePlan = null;
let activeLedger = null;

async function enableSidePanel() {
  if (!chrome.sidePanel?.setPanelBehavior) return;
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  } catch (_error) {
  }
}

chrome.runtime.onInstalled.addListener(enableSidePanel);
chrome.runtime.onStartup.addListener(enableSidePanel);
enableSidePanel();

function pushLog(level, message) {
  const line = { level, message, at: new Date().toLocaleTimeString() };
  logs.push(line);
  if (logs.length > 400) logs = logs.slice(-400);
  broadcast({ type: "log", line });
}

function broadcast(message) {
  for (const port of [...popupPorts, ...overlayPorts]) {
    safePostPort(port, message);
  }
}

function safePostPort(port, message) {
  try {
    port.postMessage(message);
    return true;
  } catch (_error) {
    popupPorts.delete(port);
    overlayPorts.delete(port);
    return false;
  }
}

function broadcastState() {
  broadcast({ type: "state", running, totals, taskTotals, usageByRole, lastUsage, logs, activePlan });
}

function broadcastOverlayVisibility() {
  const popupOpen = popupPorts.size > 0;
  for (const port of overlayPorts) {
    try {
      safePostPort(port, { type: "popup_visibility", popupOpen });
    } catch (_error) {
      overlayPorts.delete(port);
    }
  }
}

function updateUsage(usage, role) {
  if (!usage) return;
  lastUsage = {
    role,
    model: String(usage.model || ""),
    prompt_tokens: Number(usage.prompt_tokens || 0),
    completion_tokens: Number(usage.completion_tokens || 0),
    total_tokens: Number(usage.total_tokens || 0),
    prompt_chars: Number(usage.prompt_chars || 0),
    cached_tokens: Number(usage.cached_tokens || 0),
    cost_rub: Number(usage.cost_rub || 0)
  };
  for (const target of [totals, taskTotals, usageByRole[role]]) {
    if (!target) continue;
    target.requests += 1;
    target.prompt_tokens += lastUsage.prompt_tokens;
    target.completion_tokens += lastUsage.completion_tokens;
    target.total_tokens += lastUsage.total_tokens;
    target.prompt_chars += lastUsage.prompt_chars;
    target.cached_tokens += lastUsage.cached_tokens;
    target.cost_rub += lastUsage.cost_rub;
  }
  broadcast({ type: "usage", totals, taskTotals, usageByRole, lastUsage });
}

function connectNative() {
  if (nativePort) return nativePort;
  nativePort = chrome.runtime.connectNative(HOST_NAME);
  nativePort.onMessage.addListener((message) => {
    const pending = nativePending.get(message.id);
    if (!pending) return;
    nativePending.delete(message.id);
    if (message.ok === false) {
      pending.reject(new Error(message.error || "Native host error"));
    } else {
      pending.resolve(message);
    }
  });
  nativePort.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message || "Native host disconnected";
    nativePort = null;
    for (const pending of nativePending.values()) pending.reject(new Error(error));
    nativePending.clear();
    pushLog("error", `Native host недоступен: ${error}`);
  });
  return nativePort;
}

function disconnectNative() {
  if (!nativePort) return;
  const port = nativePort;
  nativePort = null;
  try {
    port.disconnect();
  } catch (_error) {
  }
}

function sendNative(payload, options = {}) {
  return new Promise((resolve, reject) => {
    const port = connectNative();
    const id = String(nextNativeId++);
    let timer = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
    };
    nativePending.set(id, {
      resolve: (message) => {
        cleanup();
        resolve(message);
      },
      reject: (error) => {
        cleanup();
        reject(error);
      }
    });
    if (options.timeoutMs) {
      timer = setTimeout(() => {
        if (!nativePending.has(id)) return;
        nativePending.delete(id);
        if (options.disconnectOnTimeout) disconnectNative();
        reject(new Error(options.timeoutMessage || "Native host не ответил вовремя"));
      }, options.timeoutMs);
    }
    try {
      port.postMessage({ ...payload, id });
    } catch (error) {
      cleanup();
      nativePending.delete(id);
      reject(error);
    }
  });
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) throw new Error("Нет активной вкладки");
  return tab;
}

async function taskStartTab() {
  const sourceTab = await activeTab();
  const sourceUrl = String(sourceTab.url || "");
  const startUrl = isRestrictedUrl(sourceUrl) || sourceUrl === "about:blank" ? "about:blank" : sourceUrl;
  const created = await chrome.tabs.create({
    url: startUrl,
    active: true,
    openerTabId: sourceTab.id
  });
  if (!created || !created.id) throw new Error("Не удалось открыть новую вкладку для задачи");
  if (startUrl !== "about:blank") await waitForTabComplete(created.id);
  let groupId = -1;
  try {
    groupId = await chrome.tabs.group({ tabIds: [created.id] });
    await chrome.tabGroups.update(groupId, { title: "Web AI Agent", color: "green" });
  } catch (_error) {
  }
  return { tab: created, groupId };
}

function isRestrictedUrl(url) {
  return /^(chrome|edge|browser|about|devtools|chrome-extension):\/\//i.test(String(url || ""));
}

async function ensureContent(tabId) {
  try {
    const response = await withTimeout(
      chrome.tabs.sendMessage(tabId, { type: "get_state" }),
      6000,
      "Страница не вернула DOM-снимок за 6 секунд"
    );
    if (response?.ok) return response.state;
  } catch (_error) {
    await withTimeout(
      chrome.scripting.executeScript({ target: { tabId }, files: ["content_script.js"] }),
      6000,
      "Не удалось подключить content script за 6 секунд"
    );
  }
  const response = await withTimeout(
    chrome.tabs.sendMessage(tabId, { type: "get_state" }),
    6000,
    "Content script не вернул DOM-снимок за 6 секунд"
  );
  if (!response?.ok) throw new Error(response?.error || "Content script не ответил");
  return response.state;
}

async function getAgentState(tabId) {
  try {
    return await ensureContent(tabId);
  } catch (error) {
    const tab = await chrome.tabs.get(tabId);
    if (isRestrictedUrl(tab?.url) || String(tab?.url || "") === "about:blank") {
      return {
        url: tab?.url || "",
        title: tab?.title || "",
        text: "",
        elements: []
      };
    }
    throw error;
  }
}

function waitForTabComplete(tabId, timeoutMs = 12000) {
  return new Promise((resolve) => {
    const timer = setTimeout(done, timeoutMs);
    let settled = false;
    function done() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    }
    function listener(updatedTabId, info) {
      if (updatedTabId === tabId && info.status === "complete") done();
    }
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.get(tabId).then((tab) => {
      if (tab?.status === "complete") done();
    }).catch(done);
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, timeoutMs, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

async function allTabIds() {
  const tabs = await chrome.tabs.query({});
  return new Set(tabs.filter((tab) => tab.id).map((tab) => tab.id));
}

async function resolveActionTab(currentTabId, previousTabIds, workspaceTabIds, groupId) {
  await delay(250);
  const tabs = await chrome.tabs.query({});
  const candidate = AgentCore.chooseNewChildTab(tabs, currentTabId, previousTabIds);
  if (!candidate?.id) return currentTabId;

  workspaceTabIds.add(candidate.id);
  try {
    const current = await chrome.tabs.get(currentTabId);
    if (Number.isInteger(groupId) && groupId >= 0 && current.windowId === candidate.windowId) {
      await chrome.tabs.group({ groupId, tabIds: [candidate.id] });
    }
  } catch (_error) {
  }
  try {
    await chrome.tabs.update(candidate.id, { active: true });
  } catch (_error) {
  }
  pushLog("info", `Агент продолжает в новой вкладке: ${candidate.title || candidate.url || candidate.id}`);
  return candidate.id;
}

async function workspaceTabsState(workspaceTabIds, currentTabId) {
  const tabs = [];
  for (const id of [...workspaceTabIds]) {
    try {
      const tab = await chrome.tabs.get(id);
      tabs.push({
        id,
        title: String(tab.title || ""),
        url: String(tab.url || ""),
        active: Boolean(tab.active),
        current: id === currentTabId
      });
    } catch (_error) {
      workspaceTabIds.delete(id);
    }
  }
  tabs.sort((left, right) => Number(right.current) - Number(left.current));
  return tabs;
}

async function readWorkspaceState(currentTabId, workspaceTabIds) {
  let tabId = currentTabId;
  let state;
  try {
    state = await getAgentState(tabId);
  } catch (error) {
    workspaceTabIds.delete(tabId);
    const remainingTabs = await workspaceTabsState(workspaceTabIds, tabId);
    const fallback = remainingTabs.find((tab) => tab.active) || remainingTabs[0];
    if (!fallback) throw error;
    tabId = fallback.id;
    await chrome.tabs.update(tabId, { active: true });
    state = await getAgentState(tabId);
    pushLog("warn", `Рабочая вкладка была закрыта. Продолжаю во вкладке: ${fallback.title || fallback.url || tabId}`);
  }
  return {
    tabId,
    state: {
      ...state,
      tabs: await workspaceTabsState(workspaceTabIds, tabId)
    }
  };
}

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
}

function elementForTool(state, tool) {
  const elementId = Number(tool?.arguments?.element_id || 0);
  if (!elementId) return null;
  return (state.elements || []).find((element) => Number(element.id) === elementId) || null;
}

function elementSignature(element) {
  const context = element?.context || {};
  return normalizeText([
    element?.tag,
    element?.role,
    element?.name,
    element?.value,
    element?.href,
    context.heading,
    context.containerTag,
    context.containerRole,
    context.containerText,
    context.parentText
  ].filter(Boolean).join("|")).slice(0, 520);
}

function actionSignature(state, tool) {
  const args = tool.arguments || {};
  const element = elementForTool(state, tool);
  const elementText = elementSignature(element);

  if (tool.name === "click") return `click:${elementText || args.element_id || ""}`;
  if (tool.name === "type_text") return `type:${elementText || args.element_id || ""}:${String(args.text || "")}:${Boolean(args.clear_first)}`;
  if (tool.name === "press_key") return `press:${String(args.key || "").toLowerCase()}`;
  if (tool.name === "scroll") return `scroll:${String(args.direction || "").toLowerCase()}`;
  if (tool.name === "go_to_url") return `url:${String(args.url || "").trim().toLowerCase()}`;
  return `${tool.name}:${JSON.stringify(args)}`;
}

function compactToolForHistory(tool) {
  const args = { ...(tool.arguments || {}) };
  if (typeof args.text === "string" && args.text.length > 240) {
    args.text = `${args.text.slice(0, 220)}... [${args.text.length} chars]`;
  }
  if (typeof args.summary === "string" && args.summary.length > 300) {
    args.summary = `${args.summary.slice(0, 280)}... [${args.summary.length} chars]`;
  }
  if (Array.isArray(args.items)) {
    args.items = args.items.map((item) => {
      if (typeof item?.content !== "string" || item.content.length <= 320) return item;
      return { ...item, content: `${item.content.slice(0, 300)}... [${item.content.length} chars]` };
    });
  }
  return `${tool.name} ${JSON.stringify(args)}`;
}

function planningState(rawState, blockedClickTargets, hiddenElementPredicate = null) {
  const elements = rawState.elements || [];
  const visibleElements = elements.filter((element) => {
    if (blockedClickTargets.has(elementSignature(element))) return false;
    if (hiddenElementPredicate && hiddenElementPredicate(element)) return false;
    return true;
  });
  const blockedCount = elements.length - visibleElements.length;
  if (!blockedCount) return rawState;
  return {
    ...rawState,
    text: `${rawState.text || ""}\n\nAgent note: ${blockedCount} blocked or premature target(s) are hidden from the element list. Do not try blocked/repeated/premature targets; choose another element, editable field, search, keyboard, scroll, or go_to_url.`,
    elements: visibleElements
  };
}

function stateFingerprint(state) {
  const elements = (state.elements || [])
    .slice(0, 80)
    .map((element) => [
      element.tag || "",
      element.role || "",
      normalizeText(element.name).slice(0, 80),
      normalizeText(element.value).slice(0, 60),
      normalizeText(element.href).slice(0, 120)
    ].join(":"))
    .join("|");
  return [
    normalizeText(state.url),
    normalizeText(state.title),
    Number(state.viewport?.scrollX || 0),
    Number(state.viewport?.scrollY || 0),
    normalizeText(state.text).slice(0, 3000),
    elements
  ].join("\n");
}

function isSendElement(element) {
  const text = normalizeText([
    element?.name,
    element?.value,
    element?.role,
    element?.tag
  ].filter(Boolean).join(" "));
  return /\b(send|submit)\b/.test(text) ||
    text.includes("отправить") ||
    text.includes("ctrl-enter") ||
    text.includes("ctrl+enter");
}

function isApplyElement(element) {
  const text = normalizeText([
    element?.name,
    element?.value,
    element?.role,
    element?.tag,
    element?.href
  ].filter(Boolean).join(" "));
  return text.includes("откликнуться") ||
    text.includes("отклик") ||
    text.includes("apply") ||
    text.includes("respond") ||
    text.includes("response");
}

function hasPlaceholderText(value) {
  const text = String(value || "");
  return /\[[^\]]+\]/.test(text) ||
    /\{[^}]+\}/.test(text) ||
    /<[^>]+>/.test(text);
}

function hasDraftMarkerText(value) {
  const text = normalizeText(value);
  return text.includes("уточню") ||
    text.includes("укажите") ||
    text.includes("вставьте") ||
    text.includes("добавлю ссылку") ||
    text.includes("ссылка на ваш") ||
    text.includes("ссылка на github") ||
    text.includes("см. по ссылке") ||
    text.includes("ваш github") ||
    text.includes("ваш профиль") ||
    text.includes("ваше резюме") ||
    text.includes("не найдено в резюме") ||
    text.includes("данные не найдены");
}

function isSubmitLikeElement(element) {
  const text = normalizeText([
    element?.name,
    element?.value,
    element?.role,
    element?.tag,
    element?.href
  ].filter(Boolean).join(" "));
  return isSendElement(element) ||
    isApplyElement(element) ||
    text.includes("submit") ||
    text.includes("confirm") ||
    text.includes("checkout") ||
    text.includes("подтвердить") ||
    text.includes("оформить");
}

function isDestructiveElement(element) {
  return AgentCore.isDestructiveElement(element);
}

function currentStepAllowsDestructiveAction(step) {
  return ["act", "finalize"].includes(normalizeText(step?.kind));
}

function createTaskLedger(task) {
  return {
    version: 4,
    task,
    phase: "observe",
    requirements: { determined_by_plan: true },
    taskComplete: false,
    facts: [],
    currentItem: null,
    completedItems: [],
    warnings: [],
    constraints: [],
    nextGoal: ""
  };
}

function mergeUniqueBy(items, incoming, keyFn, limit = 40) {
  const map = new Map();
  for (const item of [...(items || []), ...(Array.isArray(incoming) ? incoming : [])]) {
    if (!item || typeof item !== "object") continue;
    const key = keyFn(item);
    if (!key) continue;
    map.set(key, item);
  }
  return Array.from(map.values()).slice(-limit);
}

function mergeLedgerAnalysis(ledger, analysis) {
  if (!analysis || typeof analysis !== "object") return ledger;
  if (analysis.phase) ledger.phase = String(analysis.phase);
  if (typeof analysis.task_complete === "boolean") {
    ledger.taskComplete = analysis.task_complete;
  }
  ledger.facts = mergeUniqueBy(
    ledger.facts,
    analysis.facts,
    (item) => `${normalizeText(item.step_id)}:${normalizeText(item.key)}:${normalizeText(item.value)}`,
    60
  );
  if (analysis.current_item && typeof analysis.current_item === "object") {
    ledger.currentItem = analysis.current_item;
  }
  ledger.completedItems = mergeUniqueBy(
    ledger.completedItems,
    (analysis.completed_items || []).map((item) => ({ ...item, record_type: "verifier" })),
    (item) => `${normalizeText(item.step_id)}:${normalizeText(item.record_type)}:${normalizeText(item.title)}:${normalizeText(item.url)}`,
    30
  );
  ledger.warnings = mergeUniqueBy(
    (ledger.warnings || []).map((value) => ({ value })),
    (analysis.warnings || []).map((value) => ({ value })),
    (item) => normalizeText(item.value),
    20
  ).map((item) => item.value);
  ledger.constraints = mergeUniqueBy(
    (ledger.constraints || []).map((value) => ({ value })),
    (analysis.constraints || []).map((value) => ({ value })),
    (item) => normalizeText(item.value),
    20
  ).map((item) => item.value);
  if (analysis.next_goal) ledger.nextGoal = String(analysis.next_goal);
  return ledger;
}

async function navigate(tabId, url) {
  await chrome.tabs.update(tabId, { url });
  await waitForTabComplete(tabId);
  await delay(600);
}

async function executeTool(tabId, tool, expectedTarget = null) {
  const name = tool.name;
  const args = tool.arguments || {};
  if (name === "finish_task") {
    return String(args.summary || "Готово.");
  }
  if (name === "go_to_url") {
    let url = String(args.url || "").trim();
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    await navigate(tabId, url);
    return `URL открыт: ${url}`;
  }
  if (["click", "type_text", "press_key", "scroll"].includes(name)) {
    await ensureContent(tabId);
    const enrichedTool = expectedTarget && ["click", "type_text"].includes(name)
      ? {
          ...tool,
          arguments: {
            ...(tool.arguments || {}),
            expected_target: {
              tag: expectedTarget.tag || "",
              role: expectedTarget.role || "",
              name: expectedTarget.name || "",
              href: expectedTarget.href || "",
              editable: Boolean(expectedTarget.editable),
              context: expectedTarget.context || {}
            }
          }
        }
      : tool;
    const response = await withTimeout(
      chrome.tabs.sendMessage(tabId, { type: "execute_tool", tool: enrichedTool }),
      8000,
      `${name} не получил ответ страницы за 8 секунд`
    );
    if (!response?.ok) throw new Error(response?.error || `Не удалось выполнить ${name}`);
    await delay(650);
    return response.result || `${name} выполнен`;
  }
  throw new Error(`Неизвестный инструмент: ${name}`);
}

function setActivePlan(plan) {
  activePlan = plan ? AgentCore.promptView(plan) : null;
  if (activePlan?.current_step && activeLedger) {
    activePlan.current_step.progress = AgentCore.requiredOutputProgress(
      activeLedger,
      AgentCore.currentStep(plan)
    );
  }
  broadcastState();
}

function logExecutionPlan(plan, label = "План задачи") {
  pushLog("info", `${label}:`);
  for (const line of AgentCore.logLines(plan)) pushLog("info", line);
}

function currentStepAllowsFinalAction(step) {
  return ["act", "finalize", "verify"].includes(normalizeText(step?.kind));
}

function sameUrl(left, right) {
  return Boolean(normalizedUrl(left)) && normalizedUrl(left) === normalizedUrl(right);
}

function normalizedUrl(value) {
  return String(value || "").trim().replace(/\/$/, "").toLowerCase();
}

function canonicalPageKey(value) {
  try {
    const url = new URL(String(value || ""));
    return `${url.origin}${url.pathname}`.replace(/\/$/, "").toLowerCase();
  } catch (_error) {
    return normalizedUrl(value);
  }
}

function resourceUrlKey(value) {
  try {
    const url = new URL(String(value || ""));
    return `${url.origin}${url.pathname}${url.hash}`.replace(/\/$/, "").toLowerCase();
  } catch (_error) {
    return normalizedUrl(value);
  }
}

function trustedInputForUrl(value, trustedInputs) {
  return AgentCore.matchTrustedInputByUrl(value, trustedInputs);
}

function stateLooksNotFound(state) {
  const text = normalizeText(`${state?.title || ""} ${state?.text || ""}`).slice(0, 2500);
  return /\b(404|410)\b/.test(text) ||
    text.includes("page not found") ||
    text.includes("страница не найдена") ||
    text.includes("страницы не существует");
}

function mergeRecordedProgress(ledger, args, state, currentStep) {
  const compositionStep = normalizeText(currentStep?.kind) === "compose";
  const classificationStep = normalizeText(currentStep?.kind) === "classify";
  let normalizedClassifications = 0;
  const inputBoundStep = ["enrich", "classify", "compose", "act", "finalize"].includes(normalizeText(currentStep?.kind));
  const priorOutputBatch = inputBoundStep ? AgentCore.latestPriorOutputBatch(ledger, currentStep) : [];
  const priorInputItems = inputBoundStep ? AgentCore.latestPriorOutputItems(ledger, currentStep) : [];
  const hasInputContract = priorOutputBatch.length > 0;
  const requiresDistinctUrls = (currentStep?.requiredOutputs || []).some((item) => (
    Number(item.count || 0) > 1 &&
    (item.fields || []).some((field) => normalizeText(field) === "url")
  ));
  const existingOutputItems = outputItemsForStep(ledger, currentStep);
  const submittedOutputItems = [];
  const knownUrls = new Set([
    normalizedUrl(state?.url),
    ...(state?.elements || []).map((element) => normalizedUrl(element.href)),
    ...(ledger?.completedItems || []).map((item) => normalizedUrl(item.url))
  ].filter(Boolean));
  const facts = (Array.isArray(args?.facts) ? args.facts : [])
    .filter(() => !compositionStep)
    .filter((item) => item?.key && item?.value && knownUrls.has(normalizedUrl(item.source_url)))
    .filter((item) => !hasInputContract || Boolean(trustedInputForUrl(item.source_url, priorInputItems)))
    .map((item) => ({ key: item.key, value: item.value, source: item.source_url, step_id: currentStep?.id || "" }));
  const items = (Array.isArray(args?.items) ? args.items : [])
    .filter((item) => item?.title && item?.url && knownUrls.has(normalizedUrl(item.url)))
    .map((item) => ({
      item,
      trustedInput: hasInputContract ? trustedInputForUrl(item.url, priorInputItems) : null
    }))
    .filter(({ trustedInput }) => !hasInputContract || Boolean(trustedInput))
    .map(({ item, trustedInput }) => ({
      ...item,
      title: trustedInput?.title || item.title,
      url: trustedInput?.url || item.url
    }))
    .filter((item) => {
      if (!requiresDistinctUrls) return true;
      if (
        !item.url ||
        existingOutputItems.some((existing) => AgentCore.sameResourceIdentity(existing.url, item.url)) ||
        submittedOutputItems.some((existing) => AgentCore.sameResourceIdentity(existing.url, item.url))
      ) return false;
      submittedOutputItems.push(item);
      return true;
    })
    .filter((item) => !compositionStep || (
      String(item.content || "").trim().length >= 80 &&
      !hasPlaceholderText(item.content) &&
      !hasDraftMarkerText(item.content)
    ))
    .map((item) => {
      const output = {
        ...item,
        content: String(item.content || "").trim().slice(0, 5000),
        step_id: currentStep?.id || "",
        record_type: "output"
      };
      if (!classificationStep) {
        delete output.selected;
      } else if (output.selected === false && AgentCore.classificationRequiresSelection(output)) {
        output.selected = true;
        normalizedClassifications += 1;
      }
      return output;
    });
  const factKey = (item) => `${normalizeText(item.step_id)}:${normalizeText(item.key)}:${normalizeText(item.value)}`;
  const itemKey = (item) => `${normalizeText(item.step_id)}:${normalizeText(item.record_type)}:${normalizeText(item.title)}:${normalizedUrl(item.url)}`;
  const existingFactKeys = new Set((ledger.facts || []).map(factKey));
  const existingItemKeys = new Set((ledger.completedItems || []).map(itemKey));
  const newFacts = facts.filter((item) => !existingFactKeys.has(factKey(item)));
  const newItems = items.filter((item) => !existingItemKeys.has(itemKey(item)));
  ledger.facts = mergeUniqueBy(
    ledger.facts,
    facts,
    factKey,
    80
  );
  ledger.completedItems = mergeUniqueBy(
    ledger.completedItems,
    items,
    itemKey,
    50
  );
  if ((facts.length || items.length) && args?.summary) ledger.nextGoal = String(args.summary).slice(0, 1000);
  return {
    ledger,
    acceptedFacts: newFacts.length,
    acceptedItems: newItems.length,
    normalizedClassifications
  };
}

function mergePageObservation(ledger, analysis, state, currentStep) {
  const observation = analysis?.page_observation;
  if (!observation || observation.relevant !== true || !currentStep?.id) {
    return { observationAdded: false, outputAdded: false };
  }
  if (normalizedUrl(observation.url) !== normalizedUrl(state?.url) || stateLooksNotFound(state)) {
    return { observationAdded: false, outputAdded: false };
  }
  const title = String(observation.title || state?.title || "").trim();
  const fields = Array.isArray(observation.fields) ? observation.fields.map((item) => String(item || "").trim()).filter(Boolean) : [];
  const evidence = [String(observation.evidence || "").trim(), ...fields].filter(Boolean).join(" | ").slice(0, 1800);
  if (!title || !evidence) return { observationAdded: false, outputAdded: false };
  const before = (ledger.completedItems || []).length;
  ledger.completedItems = mergeUniqueBy(
    ledger.completedItems,
    [{ title, url: state.url, evidence, step_id: currentStep.id, record_type: "observation" }],
    (item) => `${normalizeText(item.step_id)}:${normalizeText(item.record_type)}:${resourceUrlKey(item.url)}`,
    60
  );
  const observationAdded = ledger.completedItems.length > before;
  const requiredFields = (currentStep.requiredOutputs || [])
    .flatMap((item) => item.fields || [])
    .map(normalizeText);
  const stepKind = normalizeText(currentStep.kind);
  const trustedInputs = AgentCore.latestPriorOutputItems(ledger, currentStep);
  const currentInput = trustedInputForUrl(state.url, trustedInputs);
  const enrichedInput = currentInput;
  const canAutoOutput = (
    (
      (["collect", "observe"].includes(stepKind) && observation.record_as_output === true) ||
      (stepKind === "enrich" && Boolean(enrichedInput))
    ) &&
    (currentStep.requiredOutputs || []).length > 0 &&
    !requiredFields.includes("selected")
  );
  if (!canAutoOutput) return { observationAdded, outputAdded: false };
  const content = String(observation.content || evidence).trim().slice(0, 5000);
  if (requiredFields.some((field) => ["content", "text", "preview"].includes(field)) && content.length < 20) {
    return { observationAdded, outputAdded: false };
  }
  const outputIdentity = enrichedInput || { title, url: state.url };
  const outputUrl = normalizedUrl(outputIdentity.url);
  if (outputItemsForStep(ledger, currentStep).some((item) => normalizedUrl(item.url) === outputUrl)) {
    return { observationAdded, outputAdded: false };
  }
  ledger.completedItems = mergeUniqueBy(
    ledger.completedItems,
    [{
      title: outputIdentity.title || title,
      url: outputIdentity.url,
      evidence,
      content,
      step_id: currentStep.id,
      record_type: "output"
    }],
    (item) => `${normalizeText(item.step_id)}:${normalizeText(item.record_type)}:${normalizedUrl(item.url)}`,
    60
  );
  return { observationAdded, outputAdded: true };
}

function mergeTrustedPageSnapshot(ledger, state, currentStep) {
  if (stateLooksNotFound(state)) return false;
  const snapshot = AgentCore.trustedPageSnapshot(ledger, currentStep, state);
  if (!snapshot) return false;
  ledger.completedItems = mergeUniqueBy(
    ledger.completedItems,
    [snapshot],
    (item) => `${normalizeText(item.step_id)}:${normalizeText(item.record_type)}:${normalizedUrl(item.url)}`,
    60
  );
  return true;
}

function recordedItemsForStep(ledger, currentStep) {
  if (!currentStep?.id) return [];
  return (ledger?.completedItems || []).filter((item) => item.step_id === currentStep.id);
}

function outputItemsForStep(ledger, currentStep) {
  return recordedItemsForStep(ledger, currentStep).filter((item) => item.record_type === "output");
}

function trustedInputView(items) {
  return (items || []).map((item) => ({
    title: item.title || "",
    url: item.url || "",
    evidence: String(item.evidence || "").slice(0, 500),
    selected: typeof item.selected === "boolean" ? item.selected : undefined
  }));
}

function ledgerForVerifier(ledger) {
  return {
    phase: ledger?.phase || "",
    taskComplete: Boolean(ledger?.taskComplete),
    nextGoal: ledger?.nextGoal || "",
    completedItems: (ledger?.completedItems || []).slice(-30).map((item) => ({
      ...item,
      content: typeof item.content === "string" ? item.content.slice(0, 320) : item.content
    })),
    facts: (ledger?.facts || []).slice(-24),
    warnings: (ledger?.warnings || []).slice(-8),
    constraints: (ledger?.constraints || []).slice(-8)
  };
}

function ledgerForExecutor(ledger, currentStep) {
  const priorInputs = AgentCore.latestPriorOutputItems(ledger, currentStep);
  const currentOutputs = outputItemsForStep(ledger, currentStep);
  const perInputContentLimit = priorInputs.length
    ? Math.max(320, Math.floor(5600 / priorInputs.length))
    : 800;
  const compactItem = (item, contentLimit) => ({
    title: String(item.title || "").slice(0, 300),
    url: String(item.url || "").slice(0, 2000),
    evidence: String(item.evidence || "").slice(0, 400),
    content: String(item.content || "").slice(0, contentLimit),
    selected: typeof item.selected === "boolean" ? item.selected : undefined,
    status: item.status || "",
    step_id: item.step_id || "",
    record_type: item.record_type || ""
  });
  return {
    phase: ledger?.phase || "",
    taskComplete: Boolean(ledger?.taskComplete),
    nextGoal: ledger?.nextGoal || "",
    priorInputs: priorInputs.map((item) => compactItem(item, perInputContentLimit)),
    currentOutputs: currentOutputs.map((item) => compactItem(item, 500)),
    facts: (ledger?.facts || []).slice(-12),
    warnings: (ledger?.warnings || []).slice(-6),
    constraints: (ledger?.constraints || []).slice(-6)
  };
}

function mergeActionConfirmations(ledger, analysis, state, currentStep) {
  if (!["act", "finalize"].includes(normalizeText(currentStep?.kind))) return 0;
  const trustedInputs = AgentCore.latestPriorOutputItems(ledger, currentStep);
  if (!trustedInputs.length) return 0;
  const evidenceUrl = normalizedUrl(state?.url);
  const confirmations = (Array.isArray(analysis?.action_confirmations) ? analysis.action_confirmations : [])
    .filter((item) => item?.confirmed === true && normalizedUrl(item.evidence_url) === evidenceUrl)
    .map((item) => ({ confirmation: item, input: trustedInputForUrl(item.input_url, trustedInputs) }))
    .filter(({ confirmation, input }) => input && String(confirmation.evidence || "").trim())
    .map(({ confirmation, input }) => ({
      title: input.title || confirmation.title || "Completed input",
      url: input.url,
      evidence: String(confirmation.evidence).trim().slice(0, 1600),
      step_id: currentStep.id,
      record_type: "output"
    }));
  const existingKeys = new Set(outputItemsForStep(ledger, currentStep).map((item) => normalizedUrl(item.url)));
  const newConfirmations = confirmations.filter((item) => !existingKeys.has(normalizedUrl(item.url)));
  if (!newConfirmations.length) return 0;
  ledger.completedItems = mergeUniqueBy(
    ledger.completedItems,
    newConfirmations,
    (item) => `${normalizeText(item.step_id)}:${normalizeText(item.record_type)}:${normalizedUrl(item.url)}`,
    60
  );
  return newConfirmations.length;
}

function mergeDeterministicActionConfirmation(ledger, state, currentStep, activeInput, lastAction) {
  if (!activeInput || !["act", "finalize"].includes(normalizeText(currentStep?.kind))) return false;
  const evidence = AgentCore.actionSuccessEvidence(state, lastAction);
  if (!evidence) return false;
  if (outputItemsForStep(ledger, currentStep).some((item) => (
    AgentCore.sameResourceIdentity(item.url, activeInput.url)
  ))) return false;
  ledger.completedItems = mergeUniqueBy(
    ledger.completedItems,
    [{
      title: activeInput.title || "Completed input",
      url: activeInput.url,
      evidence,
      status: "confirmed",
      step_id: currentStep.id,
      record_type: "output"
    }],
    (item) => `${normalizeText(item.step_id)}:${normalizeText(item.record_type)}:${normalizedUrl(item.url)}`,
    60
  );
  return true;
}

function isCollectionStep(currentStep) {
  return ["collect", "observe", "enrich", "classify"].includes(normalizeText(currentStep?.kind));
}

async function requestExecutionPlan({ task, state, ledger, history }) {
  const response = await sendNative({
    type: "create_task_plan",
    task,
    state,
    ledger,
    history,
    revision: 0
  });
  updateUsage(response.usage, "planner");
  const plan = AgentCore.normalizePlan(response.plan, task, 0);
  setActivePlan(plan);
  logExecutionPlan(plan, "План задачи");
  return plan;
}

function recoverCurrentPlanStep(plan, reason, history) {
  const step = AgentCore.currentStep(plan);
  if (!step) return null;
  if (!AgentCore.canRecoverCurrentStep(plan, MAX_STEP_RECOVERIES)) {
    pushLog("error", `Этап остановлен после ${MAX_STEP_RECOVERIES} попыток восстановления: ${step.objective}`);
    history.push(`STEP BLOCKED ${step.id}: ${reason}`);
    return null;
  }
  const recovered = AgentCore.recoverCurrentStep(plan, reason);
  history.push(`RECOVER CURRENT STEP ${step.id}: ${reason}`);
  setActivePlan(recovered);
  pushLog("warn", `Маршрут текущего этапа восстановлен без изменения плана (${Number(step.recoveries || 0) + 1}/${MAX_STEP_RECOVERIES}).`);
  return recovered;
}

async function runAgentTask(task) {
  if (running) {
    pushLog("warn", "Агент уже выполняет задачу. Нажми Стоп перед новой задачей.");
    return;
  }
  running = true;
  stopRequested = false;
  activePlan = null;
  activeLedger = null;
  taskTotals = emptyUsageTotals();
  usageByRole = emptyUsageByRole();
  lastUsage = { ...emptyUsageTotals(), role: "" };
  broadcastState();
  pushLog("user", `> ${task}`);

  try {
    const taskWorkspace = await taskStartTab();
    const tab = taskWorkspace.tab;
    let tabId = tab.id;
    const workspaceTabIds = new Set([tabId]);
    const agentGroupId = taskWorkspace.groupId;
    const history = [`Starting from active tab: ${tab.url || ""}`];
    const errorCounts = new Map();
    const blockedActionSignatures = new Set();
    const blockedClickTargets = new Set();
    const blockedRouteKeys = new Set();
    const failedNavigationUrls = new Set();
    const pageKeys = [];
    let ledger = createTaskLedger(task);
    activeLedger = ledger;
    let forcedFeedback = "";
    let lastAction = null;
    let lastResult = "";
    let lastActionChanged = false;
    let lastTrace = "";
    let activeInputTransaction = null;
    let workspaceState = await readWorkspaceState(tabId, workspaceTabIds);
    tabId = workspaceState.tabId;
    let state = workspaceState.state;
    let taskPlan = await requestExecutionPlan({ task, state, ledger, history });
    const resolveConditionalActionStep = () => {
      const current = AgentCore.currentStep(taskPlan);
      const update = AgentCore.resolveConditionalActionStep(taskPlan, ledger);
      if (!update.changed || !current) return update;
      taskPlan = update.plan;
      setActivePlan(taskPlan);
      blockedActionSignatures.clear();
      blockedClickTargets.clear();
      blockedRouteKeys.clear();
      errorCounts.clear();
      activeInputTransaction = null;
      pageKeys.length = 0;
      lastAction = null;
      lastResult = "";
      lastActionChanged = false;
      forcedFeedback = "";
      if (update.skipped) {
        pushLog("info", `Этап не требует действий: ${current.objective}. Выбрано объектов: 0.`);
        history.push(`Plan step ${current.id} completed without actions: ${update.reason}`);
      } else {
        pushLog("info", `Количество действий этапа: ${update.inputCount}.`);
        history.push(`Plan step ${current.id} input count bound: ${update.reason}`);
      }
      return update;
    };
    const advanceOutputBackedStep = () => {
      const completedStep = AgentCore.currentStep(taskPlan);
      const update = AgentCore.advanceSatisfiedOutputStep(taskPlan, ledger);
      if (!update.advanced || !completedStep) return false;
      taskPlan = update.plan;
      setActivePlan(taskPlan);
      pushLog("info", `Этап выполнен по счётчику результатов: ${completedStep.objective}`);
      history.push(`Plan step ${completedStep.id} completed deterministically: ${update.reason}`);
      blockedActionSignatures.clear();
      blockedClickTargets.clear();
      blockedRouteKeys.clear();
      errorCounts.clear();
      activeInputTransaction = null;
      pageKeys.length = 0;
      lastAction = null;
      lastResult = "";
      lastActionChanged = false;
      forcedFeedback = "";
      return true;
    };

    for (let stepNumber = 1; stepNumber <= MAX_STEPS; stepNumber += 1) {
      if (stopRequested) {
        pushLog("warn", "Остановлено пользователем.");
        return;
      }

      pushLog("step", `Шаг ${stepNumber}`);
      workspaceState = await readWorkspaceState(tabId, workspaceTabIds);
      tabId = workspaceState.tabId;
      state = workspaceState.state;
      pageKeys.push(canonicalPageKey(state.url));
      if (pageKeys.length > 8) pageKeys.shift();

      if (AgentCore.detectOscillation(pageKeys)) {
        const reason = "Detected repeated page state or A-B-A-B navigation without durable progress.";
        const routeToBlock = pageKeys.at(-2);
        if (routeToBlock && routeToBlock !== canonicalPageKey(state.url)) blockedRouteKeys.add(routeToBlock);
        pushLog("warn", "Обнаружен цикл страниц. Возврат по повторяющемуся маршруту заблокирован.");
        taskPlan = recoverCurrentPlanStep(taskPlan, reason, history);
        if (!taskPlan) return;
        pageKeys.length = 0;
        lastAction = null;
        lastResult = "";
        lastActionChanged = false;
        forcedFeedback = "The previous route oscillated between two pages. Continue the same current plan step, but do not return through the blocked route. Use an existing workspace tab or another visible path.";
      }

      let currentStep = AgentCore.currentStep(taskPlan);
      resolveConditionalActionStep();
      currentStep = AgentCore.currentStep(taskPlan);
      if (advanceOutputBackedStep()) currentStep = AgentCore.currentStep(taskPlan);
      if (!currentStep) {
        if (AgentCore.isComplete(taskPlan)) {
          ledger.taskComplete = true;
          pushLog("info", "Все этапы плана выполнены и подтверждены.");
          return;
        }
        pushLog("error", "Исходный план завершён, но итог задачи не подтверждён. Агент остановлен без повторного прохождения маршрута.");
        return;
      }

      if (mergeDeterministicActionConfirmation(
        ledger,
        state,
        currentStep,
        activeInputTransaction,
        lastAction
      )) {
        pushLog("info", `Подтверждено действие над объектом: ${activeInputTransaction.title}`);
        history.push(`Action confirmed deterministically: ${activeInputTransaction.title} | ${activeInputTransaction.url}`);
        activeInputTransaction = null;
        taskPlan = AgentCore.recordDurableProgress(taskPlan);
        setActivePlan(taskPlan);
        lastAction = null;
        lastResult = "";
        lastActionChanged = false;
        forcedFeedback = "";
        const progress = AgentCore.requiredOutputProgress(ledger, currentStep);
        if (progress.total > 0 && progress.done) {
          const completedStep = currentStep;
          taskPlan = AgentCore.applyVerifier(taskPlan, {
            current_plan_step_id: currentStep.id,
            step_complete: true,
            step_evidence: [`Confirmed actions complete (${progress.completed}/${progress.total}).`]
          }).plan;
          setActivePlan(taskPlan);
          pushLog("info", `Этап выполнен по подтверждённым действиям: ${completedStep.objective}`);
          history.push(`Plan step ${completedStep.id} completed from deterministic action confirmations.`);
          currentStep = AgentCore.currentStep(taskPlan);
          if (AgentCore.isComplete(taskPlan)) {
            ledger.taskComplete = true;
            pushLog("info", "Все запрошенные действия выполнены и подтверждены.");
            return;
          }
        }
      }

      const automaticVerification = AgentCore.advanceVerificationFromPriorAction(taskPlan, ledger);
      if (automaticVerification.advanced) {
        const completedStep = currentStep;
        taskPlan = automaticVerification.plan;
        setActivePlan(taskPlan);
        pushLog("info", `Финальная проверка выполнена по подтверждениям действий: ${completedStep.objective}`);
        history.push(`Verification step ${completedStep.id} completed deterministically: ${automaticVerification.reason}`);
        currentStep = AgentCore.currentStep(taskPlan);
        if (AgentCore.isComplete(taskPlan)) {
          ledger.taskComplete = true;
          pushLog("info", "Все этапы плана выполнены и подтверждены.");
          return;
        }
      }

      if (mergeTrustedPageSnapshot(ledger, state, currentStep)) {
        pushLog("info", `Прочитан объект из исходного набора: ${state.title || state.url}`);
        taskPlan = AgentCore.recordDurableProgress(taskPlan);
        setActivePlan(taskPlan);
        history.push(`Trusted input page captured deterministically: ${state.url || ""}`);
        lastAction = null;
        lastResult = "";
        lastActionChanged = false;
        forcedFeedback = "";
        if (advanceOutputBackedStep()) currentStep = AgentCore.currentStep(taskPlan);
      }

      if (normalizeText(currentStep?.kind) === "enrich") {
        const remainingInputs = AgentCore.remainingTrustedInputs(ledger, currentStep);
        const currentRemainingInput = trustedInputForUrl(state.url, remainingInputs);
        if (remainingInputs.length && !currentRemainingInput) {
          const nextInput = remainingInputs[0];
          const automaticTool = { name: "go_to_url", arguments: { url: nextInput.url } };
          try {
            pushLog("tool", compactToolForHistory(automaticTool));
            await navigate(tabId, nextInput.url);
            taskPlan = AgentCore.recordAttempt(taskPlan, true);
            setActivePlan(taskPlan);
            lastAction = automaticTool;
            lastResult = `Opened next trusted input: ${nextInput.url}`;
            lastActionChanged = true;
            history.push(`Deterministic enrich navigation => ${nextInput.title} | ${nextInput.url}`);
            pushLog("result", `Открыт следующий объект: ${nextInput.title}`);
            continue;
          } catch (error) {
            const errorMessage = String(error?.message || error);
            failedNavigationUrls.add(normalizedUrl(nextInput.url));
            taskPlan = AgentCore.recordAttempt(taskPlan, false, errorMessage);
            setActivePlan(taskPlan);
            forcedFeedback = `The exact trusted input URL failed to open: ${nextInput.url}. Use another visible route to this same input without replacing it.`;
            history.push(`${forcedFeedback} Error: ${errorMessage}`);
            pushLog("error", errorMessage);
          }
        }
      }

      if (["act", "finalize"].includes(normalizeText(currentStep?.kind)) && !activeInputTransaction) {
        const remainingInputs = AgentCore.remainingTrustedInputs(ledger, currentStep);
        const currentRemainingInput = trustedInputForUrl(state.url, remainingInputs);
        if (remainingInputs.length && !currentRemainingInput) {
          const nextInput = remainingInputs[0];
          const automaticTool = { name: "go_to_url", arguments: { url: nextInput.url } };
          try {
            pushLog("tool", compactToolForHistory(automaticTool));
            await navigate(tabId, nextInput.url);
            taskPlan = AgentCore.recordAttempt(taskPlan, true);
            setActivePlan(taskPlan);
            lastAction = automaticTool;
            lastResult = `Opened next action input: ${nextInput.url}`;
            lastActionChanged = true;
            history.push(`Deterministic action navigation => ${nextInput.title} | ${nextInput.url}`);
            pushLog("result", `Открыт следующий объект для действия: ${nextInput.title}`);
            continue;
          } catch (error) {
            const errorMessage = String(error?.message || error);
            failedNavigationUrls.add(normalizedUrl(nextInput.url));
            taskPlan = AgentCore.recordAttempt(taskPlan, false, errorMessage);
            setActivePlan(taskPlan);
            forcedFeedback = `The selected action input failed to open: ${nextInput.url}. Reach this exact input through another visible route.`;
            history.push(`${forcedFeedback} Error: ${errorMessage}`);
            pushLog("error", errorMessage);
          }
        }
      }

      if (stepNumber === 1 || lastAction) {
        try {
          const verification = await sendNative({
            type: "analyze_progress",
            task,
            state,
            ledger: ledgerForVerifier(ledger),
            history,
            last_action: lastAction,
            last_result: lastResult,
            execution_plan: AgentCore.promptView(taskPlan),
            current_plan_step: AgentCore.promptView(taskPlan).current_step,
            trusted_inputs: trustedInputView(AgentCore.latestPriorOutputItems(ledger, currentStep))
          });
          updateUsage(verification.usage, "verifier");
          ledger = mergeLedgerAnalysis(ledger, verification.analysis);
          const pageProgress = mergePageObservation(ledger, verification.analysis, state, currentStep);
          if (pageProgress.observationAdded) {
            pushLog("info", `Сохранено наблюдение текущего этапа: ${state.title || state.url}`);
          }
          if (pageProgress.outputAdded) {
            pushLog("info", `Автоматически сохранён объект текущего этапа: ${state.title || state.url}`);
            taskPlan = AgentCore.recordDurableProgress(taskPlan);
            setActivePlan(taskPlan);
            if (advanceOutputBackedStep()) continue;
          }
          const confirmedActions = mergeActionConfirmations(
            ledger,
            verification.analysis,
            state,
            currentStep
          );
          if (confirmedActions) {
            pushLog("info", `Подтверждено выполненных объектов текущего этапа: ${confirmedActions}.`);
            taskPlan = AgentCore.recordDurableProgress(taskPlan);
            setActivePlan(taskPlan);
            if (
              activeInputTransaction &&
              outputItemsForStep(ledger, currentStep).some((item) => normalizedUrl(item.url) === normalizedUrl(activeInputTransaction.url))
            ) {
              activeInputTransaction = null;
            }
          } else if (activeInputTransaction) {
            forcedFeedback = [
              forcedFeedback,
              `The current input transaction is still unconfirmed: ${activeInputTransaction.title} | ${activeInputTransaction.url}. Stay on this input, inspect the visible form/status, finish missing fields, and do not switch to another input yet.`
            ].filter(Boolean).join("\n");
          }
          const verifiedAnalysis = AgentCore.enforceRequiredOutputs(
            verification.analysis,
            ledger,
            currentStep
          );
          const planUpdate = AgentCore.applyVerifier(taskPlan, verifiedAnalysis);
          taskPlan = planUpdate.plan;
          setActivePlan(taskPlan);
          if (planUpdate.advanced) {
            pushLog("info", `Этап выполнен: ${currentStep.objective}`);
            history.push(`Plan step ${currentStep.id} completed with evidence: ${JSON.stringify(verifiedAnalysis?.step_evidence || [])}`);
            blockedActionSignatures.clear();
            blockedClickTargets.clear();
            blockedRouteKeys.clear();
            errorCounts.clear();
            activeInputTransaction = null;
            pageKeys.length = 0;
            lastAction = null;
            lastResult = "";
            lastActionChanged = false;
            currentStep = AgentCore.currentStep(taskPlan);
            if (AgentCore.isComplete(taskPlan)) {
              ledger.taskComplete = true;
              pushLog("info", "Все этапы плана выполнены и подтверждены.");
              return;
            }
          }
          if (ledger.taskComplete && AgentCore.isComplete(taskPlan)) {
            pushLog("info", "Задача выполнена и подтверждена проверкой.");
            return;
          }
          if (planUpdate.needsRecovery && !planUpdate.advanced) {
            const stalledStep = AgentCore.currentStep(taskPlan);
            const hasFailureEvidence = stalledStep && (
              stalledStep.noProgress >= 1 ||
              /failed|error|blocked|не удалось|ошиб/i.test(lastResult)
            );
            if (hasFailureEvidence) {
              pushLog("warn", "Проверка обнаружила сбой маршрута текущего этапа.");
              taskPlan = recoverCurrentPlanStep(taskPlan, planUpdate.reason, history);
              if (!taskPlan) return;
              currentStep = AgentCore.currentStep(taskPlan);
              lastAction = null;
              lastResult = "";
              lastActionChanged = false;
            } else {
              history.push(`Verifier recovery deferred until route failure is observable: ${planUpdate.reason}`);
            }
          }
        } catch (error) {
          history.push(`Verifier failed: ${String(error?.message || error)}`);
        }
      }

      const recoveryCheck = AgentCore.needsRecovery(taskPlan);
      if (recoveryCheck.needed) {
        pushLog("warn", `Этап не продвигается: ${recoveryCheck.reason}`);
        taskPlan = recoverCurrentPlanStep(taskPlan, recoveryCheck.reason, history);
        if (!taskPlan) return;
        currentStep = AgentCore.currentStep(taskPlan);
        pageKeys.length = 0;
        lastAction = null;
        lastResult = "";
        lastActionChanged = false;
        forcedFeedback = "Continue the same current plan step using a different visible route. The original plan order is fixed, and previously blocked actions remain blocked.";
      }

      currentStep = AgentCore.currentStep(taskPlan);
      if (!currentStep) continue;
      const recordedItems = recordedItemsForStep(ledger, currentStep);
      const outputItems = outputItemsForStep(ledger, currentStep);
      const usesPriorObjects = ["enrich", "classify", "compose", "act", "finalize", "verify"].includes(normalizeText(currentStep.kind));
      const restrictNavigationToInputs = ["enrich", "classify", "compose", "act", "finalize"].includes(normalizeText(currentStep.kind));
      const inputItems = usesPriorObjects ? AgentCore.latestPriorOutputItems(ledger, currentStep) : [];
      const completedInputKeys = new Set(outputItems.map((item) => normalizedUrl(item.url)));
      const remainingInputItems = inputItems.filter((item) => !completedInputKeys.has(normalizedUrl(item.url)));
      const currentPageInput = usesPriorObjects ? trustedInputForUrl(state.url, inputItems) : null;
      const currentPageInputPending = Boolean(
        currentPageInput &&
        !completedInputKeys.has(normalizedUrl(currentPageInput.url))
      );
      const recordedUrls = new Set(outputItems.map((item) => resourceUrlKey(item.url)).filter(Boolean));
      const progressBeforeDecision = AgentCore.requiredOutputProgress(ledger, currentStep);
      const requireProgressTool = AgentCore.requiresProgressRecording(ledger, currentStep);
      const trace = `${currentStep.id}|${state.url}`;
      if (trace !== lastTrace) {
        pushLog("info", `Текущий этап: ${currentStep.objective}`);
        pushLog("info", `Страница: ${state.title || "без заголовка"} | ${state.url || "без URL"}`);
        lastTrace = trace;
      }
      const hidePrematureTarget = (element) => {
        if (!currentStepAllowsFinalAction(currentStep) && isSubmitLikeElement(element)) return true;
        if (!currentStepAllowsDestructiveAction(currentStep) && isDestructiveElement(element)) return true;
        if (currentPageInputPending && element?.href) return true;
        if (
          restrictNavigationToInputs &&
          remainingInputItems.length &&
          element?.href &&
          !trustedInputForUrl(element.href, remainingInputItems)
        ) return true;
        if (isCollectionStep(currentStep) && element?.href && recordedUrls.has(resourceUrlKey(element.href))) return true;
        if (element?.href && blockedRouteKeys.has(canonicalPageKey(element.href))) return true;
        return false;
      };
      const plannerState = planningState(state, blockedClickTargets, hidePrematureTarget);
      const stepFeedback = [
        forcedFeedback,
        `CURRENT PLAN STEP ${currentStep.id}: ${currentStep.objective}`,
        `SUCCESS EVIDENCE REQUIRED: ${(currentStep.success_evidence || []).join(" | ")}`,
        (currentStep.requiredOutputs || []).length ? `REQUIRED OUTPUT CONTRACT: ${JSON.stringify(currentStep.requiredOutputs)}. For count N, record N separate output items. Never place an array of N objects inside one item's content.` : "",
        remainingInputItems.length ? `REMAINING TRUSTED INPUT OBJECTS (${remainingInputItems.length}/${inputItems.length}): ${remainingInputItems.map((item) => `${item.title} | ${item.url}`).join(" || ")}. Work on one of these exact objects next; do not substitute merely observed alternatives.` : "",
        currentPageInputPending ? `CURRENT TRUSTED INPUT IS OPEN BUT NOT RECORDED: ${currentPageInput.title} | ${currentPageInput.url}. Record its complete visible content now with record_progress before any navigation.` : "",
        requireProgressTool ? `PARTIAL OUTPUT CONTRACT: ${progressBeforeDecision.completed}/${progressBeforeDecision.total} unique outputs are stored. Stay on this page and call record_progress with only the missing distinct output(s). Do not navigate or repeat stored URLs.` : "",
        inputItems.length && !remainingInputItems.length ? "All trusted input objects already have outputs. Do not repeat them; let the verifier complete this stage." : "",
        outputItems.length ? `TRUSTED OUTPUTS ALREADY RECORDED FOR THIS STEP (${outputItems.length}): ${outputItems.map((item) => `${item.title} | ${item.url}`).join(" || ")}. Do not collect these exact object URLs again.` : "",
        recordedItems.length ? `PAGES OBSERVED FOR THIS STEP (${recordedItems.length}): ${recordedItems.map((item) => `${item.title} | ${item.url}`).join(" || ")}. Listing/navigation pages may be revisited when needed to reach remaining objects.` : "",
        "The initial plan and its stage order are fixed. Choose one action for this current step only. Do not restart completed steps or work on later stages.",
        "Use switch_tab when the needed page is already open in AGENT WORKSPACE TABS. Do not navigate away and reconstruct its URL.",
        lastAction && !lastActionChanged ? "The previous action produced no observable state change. Use a different target or route." : ""
      ].filter(Boolean).join("\n");
      forcedFeedback = "";

      const decision = await sendNative({
        type: "plan_step",
        task,
        state: plannerState,
        history,
        feedback: stepFeedback,
        ledger: ledgerForExecutor(ledger, currentStep),
        required_tool: requireProgressTool ? "record_progress" : "",
        execution_plan: AgentCore.promptView(taskPlan),
        current_plan_step: AgentCore.promptView(taskPlan).current_step
      });
      updateUsage(decision.usage, "executor");
      if (decision.message) history.push(`Assistant: ${decision.message}`);
      const tool = decision.tool;
      if (!tool) {
        const reason = "Executor returned no browser action for the current stage.";
        taskPlan = recoverCurrentPlanStep(taskPlan, reason, history);
        if (!taskPlan) return;
        lastAction = null;
        lastResult = "";
        lastActionChanged = false;
        forcedFeedback = "Return exactly one tool call that advances the same current plan step. Do not ask the user and do not replace the plan.";
        continue;
      }

      pushLog("tool", compactToolForHistory(tool));
      if (requireProgressTool && tool.name !== "record_progress") {
        forcedFeedback = `The current output contract is only ${progressBeforeDecision.completed}/${progressBeforeDecision.total}. Call record_progress with the missing distinct output before leaving this page.`;
        history.push(`Blocked navigation during partial output contract: ${compactToolForHistory(tool)}`);
        pushLog("warn", `Сначала дополни счётчик: ${progressBeforeDecision.completed} / ${progressBeforeDecision.total}.`);
        continue;
      }
      if (tool.name === "finish_task") {
        if (AgentCore.isComplete(taskPlan)) {
          ledger.taskComplete = true;
          pushLog("info", tool.arguments?.summary || "Готово.");
          return;
        }
        taskPlan = AgentCore.recordAttempt(taskPlan, false, "finish_task was requested before verifier completion");
        setActivePlan(taskPlan);
        forcedFeedback = "finish_task is blocked: the verifier has not confirmed the whole task and all plan stages yet. Continue the current step.";
        history.push(forcedFeedback);
        pushLog("warn", "Раннее завершение заблокировано: план ещё не подтверждён.");
        continue;
      }

      if (tool.name === "record_progress") {
        const recorded = mergeRecordedProgress(ledger, tool.arguments || {}, plannerState, currentStep);
        ledger = recorded.ledger;
        if (recorded.normalizedClassifications > 0) {
          pushLog(
            "info",
            `К удалению добавлено рекламных/спам-писем: ${recorded.normalizedClassifications}.`
          );
        }
        const requiresItemOutputs = (currentStep.requiredOutputs || []).some((item) => (
          (item.fields || []).some((field) => ["title", "url", "evidence", "content", "text", "selected", "status"].includes(normalizeText(field)))
        ));
        const accepted = requiresItemOutputs
          ? recorded.acceptedItems
          : recorded.acceptedFacts + recorded.acceptedItems;
        const outputProgress = AgentCore.requiredOutputProgress(ledger, currentStep);
        if (!accepted && outputProgress.total > 0 && outputProgress.done && advanceOutputBackedStep()) {
          lastAction = null;
          lastResult = "";
          lastActionChanged = false;
          continue;
        }
        taskPlan = accepted > 0
          ? AgentCore.recordDurableProgress(taskPlan)
          : AgentCore.recordAttempt(taskPlan, false, "record_progress contained no evidence from known URLs");
        setActivePlan(taskPlan);
        lastAction = tool;
        lastResult = accepted
          ? `Progress recorded (${recorded.acceptedFacts} facts, ${recorded.acceptedItems} items): ${String(tool.arguments?.summary || "evidence saved")}`
          : "record_progress rejected: source URLs were not present in the current state or ledger";
        lastActionChanged = accepted > 0;
        if (!accepted) {
          forcedFeedback = normalizeText(currentStep.kind) === "compose"
            ? "record_progress was rejected. For every composed artifact, use the URL of an item explicitly selected by the previous stage and put the complete final non-placeholder text in item.content (at least 80 characters). A description of the text is not the text."
            : requiresItemOutputs
              ? `record_progress added no new required item. Contract: ${JSON.stringify(currentStep.requiredOutputs)}. Record every object as a separate item with its own direct visible URL; duplicate listing-page URLs do not increase the count.`
            : "record_progress was rejected. Use exact source_url/item URLs from the current page elements or existing ledger; do not invent paths.";
        } else if (outputProgress.total > 0 && !outputProgress.done) {
          forcedFeedback = `Only ${outputProgress.completed}/${outputProgress.total} unique required outputs are stored. Stay on the current page and call record_progress with exactly the missing distinct object(s); do not repeat existing URLs.`;
        }
        history.push(`Tool ${compactToolForHistory(tool)} => ${lastResult}`);
        pushLog(accepted ? "result" : "warn", lastResult);
        if (accepted) advanceOutputBackedStep();
        continue;
      }

      const signature = actionSignature(plannerState, tool);
      if (
        restrictNavigationToInputs &&
        tool.name === "press_key" &&
        /^arrow/i.test(String(tool.arguments?.key || ""))
      ) {
        blockedActionSignatures.add(signature);
        forcedFeedback = "Arrow-key navigation is disabled for an input-bound stage. Use scroll for reading or open one exact REMAINING TRUSTED INPUT URL.";
        history.push(`Blocked sequential keyboard navigation: ${tool.arguments?.key || ""}`);
        pushLog("warn", "Переход стрелками между объектами заблокирован.");
        continue;
      }
      if (
        ["enrich", "classify"].includes(normalizeText(currentStep.kind)) &&
        tool.name === "type_text"
      ) {
        blockedActionSignatures.add(signature);
        forcedFeedback = "Typing is not part of the current read/classify stage. Record the current trusted input or open the next exact trusted URL.";
        history.push("Blocked typing during a read/classify stage.");
        pushLog("warn", "Ввод текста на этапе чтения или классификации заблокирован.");
        continue;
      }
      if (blockedActionSignatures.has(signature)) {
        taskPlan = AgentCore.recordAttempt(taskPlan, false, "Repeated blocked action");
        setActivePlan(taskPlan);
        forcedFeedback = "This exact action already failed to change the page. Choose a different action that satisfies the current step evidence.";
        history.push(`Blocked repeated action: ${signature}`);
        pushLog("warn", "Повтор бесполезного действия заблокирован.");
        continue;
      }

      if (tool.name === "switch_tab") {
        const targetTabId = Number(tool.arguments?.tab_id || 0);
        const targetTab = (plannerState.tabs || []).find((tab) => tab.id === targetTabId);
        const targetRoute = canonicalPageKey(targetTab?.url);
        if (!targetTab || !workspaceTabIds.has(targetTabId)) {
          blockedActionSignatures.add(signature);
          taskPlan = AgentCore.recordAttempt(taskPlan, false, "Requested tab is outside the agent workspace or already closed");
          setActivePlan(taskPlan);
          forcedFeedback = "switch_tab was rejected. Select a tab_id from the current AGENT WORKSPACE TABS list only.";
          history.push(forcedFeedback);
          pushLog("warn", "Переход разрешён только между вкладками текущей задачи.");
          continue;
        }
        if (targetTabId === tabId) {
          blockedActionSignatures.add(signature);
          taskPlan = AgentCore.recordAttempt(taskPlan, false, "Requested tab is already current");
          setActivePlan(taskPlan);
          forcedFeedback = "This workspace tab is already current. Use its visible elements instead of switching to it again.";
          history.push(forcedFeedback);
          pushLog("warn", "Эта вкладка уже активна для агента.");
          continue;
        }
        if (activeInputTransaction) {
          blockedActionSignatures.add(signature);
          taskPlan = AgentCore.recordAttempt(taskPlan, false, "Cannot leave an input transaction before visible confirmation");
          setActivePlan(taskPlan);
          forcedFeedback = `Do not leave ${activeInputTransaction.title} until its action is visibly confirmed and stored as a trusted output. Inspect or complete the current form/status instead.`;
          history.push(forcedFeedback);
          pushLog("warn", "Переход к следующему объекту заблокирован до подтверждения текущего.");
          continue;
        }
        if (blockedRouteKeys.has(targetRoute)) {
          blockedActionSignatures.add(signature);
          taskPlan = AgentCore.recordAttempt(taskPlan, false, "Requested tab belongs to a route blocked after oscillation");
          setActivePlan(taskPlan);
          forcedFeedback = "This tab belongs to the route that caused an A-B-A-B loop in the current step. Use another workspace tab or visible route.";
          history.push(forcedFeedback);
          pushLog("warn", "Возврат во вкладку из циклического маршрута заблокирован.");
          continue;
        }
        if (
          usesPriorObjects &&
          remainingInputItems.length &&
          trustedInputForUrl(targetTab.url, outputItems)
        ) {
          blockedActionSignatures.add(signature);
          taskPlan = AgentCore.recordAttempt(taskPlan, false, "Requested tab belongs to an input already completed in this stage");
          setActivePlan(taskPlan);
          forcedFeedback = "This input already has a trusted output for the current stage. Switch to one of the REMAINING TRUSTED INPUT OBJECTS.";
          history.push(forcedFeedback);
          pushLog("warn", "Повтор уже выполненного объекта заблокирован.");
          continue;
        }
        await chrome.tabs.update(targetTabId, { active: true });
        tabId = targetTabId;
        workspaceState = await readWorkspaceState(tabId, workspaceTabIds);
        state = workspaceState.state;
        taskPlan = AgentCore.recordAttempt(taskPlan, true);
        setActivePlan(taskPlan);
        lastAction = tool;
        lastResult = `Switched to workspace tab ${targetTabId}: ${targetTab.title || targetTab.url}`;
        lastActionChanged = true;
        history.push(`Tool ${compactToolForHistory(tool)} => ${lastResult}`);
        pushLog("result", lastResult);
        continue;
      }

      if (tool.name === "go_to_url" && sameUrl(state.url, tool.arguments?.url) && ((state.elements || []).length || normalizeText(state.text).length > 40)) {
        blockedActionSignatures.add(signature);
        taskPlan = AgentCore.recordAttempt(taskPlan, false, "Attempted to refresh the same healthy page");
        setActivePlan(taskPlan);
        forcedFeedback = "Refreshing the same healthy URL is blocked because it does not advance the current step. Use the visible page or choose a different route.";
        history.push(`Blocked same-URL refresh: ${state.url}`);
        pushLog("warn", "Обновление той же страницы заблокировано.");
        continue;
      }

      if (tool.name === "go_to_url" && activeInputTransaction) {
        blockedActionSignatures.add(signature);
        taskPlan = AgentCore.recordAttempt(taskPlan, false, "Cannot navigate away before the current input transaction is confirmed");
        setActivePlan(taskPlan);
        forcedFeedback = `Navigation away is blocked until ${activeInputTransaction.title} is visibly completed and confirmed. Continue with the current form/status.`;
        history.push(forcedFeedback);
        pushLog("warn", "Навигация заблокирована до подтверждения текущего объекта.");
        continue;
      }

      if (
        tool.name === "go_to_url" &&
        currentPageInputPending &&
        !trustedInputForUrl(tool.arguments?.url, [currentPageInput])
      ) {
        blockedActionSignatures.add(signature);
        forcedFeedback = "The current trusted input must be recorded before leaving it. Call record_progress with its visible content.";
        history.push(`Blocked leaving unrecorded input: ${currentPageInput.url}`);
        pushLog("warn", "Нельзя покинуть письмо до сохранения его содержимого.");
        continue;
      }

      if (tool.name === "go_to_url" && failedNavigationUrls.has(normalizedUrl(tool.arguments?.url))) {
        blockedActionSignatures.add(signature);
        taskPlan = AgentCore.recordAttempt(taskPlan, false, "Previously opened URL returned a not-found page");
        setActivePlan(taskPlan);
        forcedFeedback = "This URL previously returned a not-found page. Use a visible recorded link instead of reconstructing the path.";
        history.push(`Blocked known invalid URL: ${tool.arguments?.url || ""}`);
        pushLog("warn", "Повторный переход на несуществующую страницу заблокирован.");
        continue;
      }

      if (
        tool.name === "go_to_url" &&
        restrictNavigationToInputs &&
        inputItems.length &&
        !trustedInputForUrl(tool.arguments?.url, remainingInputItems)
      ) {
        blockedActionSignatures.add(signature);
        taskPlan = AgentCore.recordAttempt(taskPlan, false, "Navigation target is outside the remaining trusted inputs");
        setActivePlan(taskPlan);
        forcedFeedback = "Open one exact URL from REMAINING TRUSTED INPUT OBJECTS. Folder, adjacent-item, recommendation, and unrelated URLs are blocked for this stage.";
        history.push(`Blocked non-input navigation: ${tool.arguments?.url || ""}`);
        pushLog("warn", "Переход разрешён только к оставшимся объектам текущего этапа.");
        continue;
      }

      if (
        tool.name === "go_to_url" &&
        blockedRouteKeys.has(canonicalPageKey(tool.arguments?.url)) &&
        canonicalPageKey(tool.arguments?.url) !== canonicalPageKey(state.url)
      ) {
        blockedActionSignatures.add(signature);
        taskPlan = AgentCore.recordAttempt(taskPlan, false, "Attempted to return through a route blocked after oscillation");
        setActivePlan(taskPlan);
        forcedFeedback = "This route caused an A-B-A-B loop in the current step and is blocked. Use another visible route or an unblocked workspace tab.";
        history.push(`Blocked oscillating route: ${tool.arguments?.url || ""}`);
        pushLog("warn", "Возврат по циклическому маршруту заблокирован.");
        continue;
      }

      if (tool.name === "go_to_url" && isCollectionStep(currentStep) && recordedUrls.has(resourceUrlKey(tool.arguments?.url))) {
        blockedActionSignatures.add(signature);
        taskPlan = AgentCore.recordAttempt(taskPlan, false, "Attempted to revisit an item already recorded for this step");
        setActivePlan(taskPlan);
        forcedFeedback = "This page is already recorded for the current collection step. Use an unrecorded URL or record/complete the remaining output.";
        history.push(`Blocked revisit of recorded page: ${tool.arguments?.url || ""}`);
        pushLog("warn", "Повторное открытие уже сохранённой страницы заблокировано.");
        continue;
      }

      const targetElement = ["click", "type_text"].includes(tool.name) ? elementForTool(plannerState, tool) : null;
      if (tool.name === "click" && !targetElement) {
        blockedActionSignatures.add(signature);
        taskPlan = AgentCore.recordAttempt(taskPlan, false, "Click target is not present in the filtered current element list");
        setActivePlan(taskPlan);
        forcedFeedback = "The requested element is unavailable or blocked for the current stage. Use a currently listed element or an exact remaining trusted input URL.";
        history.push(forcedFeedback);
        pushLog("warn", "Клик по скрытому или устаревшему элементу заблокирован.");
        continue;
      }
      const destructiveTarget = tool.name === "click" && isDestructiveElement(targetElement);
      const currentTrustedInput = usesPriorObjects ? trustedInputForUrl(state.url, inputItems) : null;
      if (
        tool.name === "click" &&
        restrictNavigationToInputs &&
        remainingInputItems.length &&
        targetElement?.href &&
        !trustedInputForUrl(targetElement.href, remainingInputItems) &&
        !destructiveTarget &&
        !isSubmitLikeElement(targetElement)
      ) {
        blockedClickTargets.add(elementSignature(targetElement));
        taskPlan = AgentCore.recordAttempt(taskPlan, false, "Clicked link is outside the remaining trusted inputs");
        setActivePlan(taskPlan);
        forcedFeedback = "This link leaves the trusted input set. Open one exact REMAINING TRUSTED INPUT OBJECT instead.";
        history.push(forcedFeedback);
        pushLog("warn", "Ссылка вне исходного набора объектов заблокирована.");
        continue;
      }
      const transactionInput = (
        tool.name === "click" &&
        (isSubmitLikeElement(targetElement) || destructiveTarget) &&
        usesPriorObjects
      ) ? currentTrustedInput : null;
      if (tool.name === "click" && isSubmitLikeElement(targetElement) && !currentStepAllowsFinalAction(currentStep)) {
        if (targetElement) blockedClickTargets.add(elementSignature(targetElement));
        taskPlan = AgentCore.recordAttempt(taskPlan, false, "Final action attempted before its plan stage");
        setActivePlan(taskPlan);
        forcedFeedback = "A final submit/send/checkout action is blocked during this stage. Complete the current step and its evidence first.";
        history.push(forcedFeedback);
        pushLog("warn", "Финальное действие пока не соответствует текущему этапу.");
        continue;
      }

      if (destructiveTarget && !currentStepAllowsDestructiveAction(currentStep)) {
        if (targetElement) blockedClickTargets.add(elementSignature(targetElement));
        taskPlan = AgentCore.recordAttempt(taskPlan, false, "Destructive action attempted outside an act/finalize stage");
        setActivePlan(taskPlan);
        forcedFeedback = "Delete/remove/trash/spam actions are blocked during this stage. Complete the current evidence contract without modifying or deleting objects.";
        history.push(forcedFeedback);
        pushLog("warn", "Разрушительное действие заблокировано на этапе чтения/анализа.");
        continue;
      }

      if (destructiveTarget && usesPriorObjects && inputItems.length && !currentTrustedInput) {
        if (targetElement) blockedClickTargets.add(elementSignature(targetElement));
        taskPlan = AgentCore.recordAttempt(taskPlan, false, "Destructive action targeted an object outside the selected trusted inputs");
        setActivePlan(taskPlan);
        forcedFeedback = "This destructive action is not on a selected trusted input page. Open one exact REMAINING TRUSTED INPUT OBJECT and act only on that object.";
        history.push(forcedFeedback);
        pushLog("warn", "Разрушительное действие над посторонним объектом заблокировано.");
        continue;
      }

      if (tool.name === "type_text" && (hasPlaceholderText(tool.arguments?.text) || hasDraftMarkerText(tool.arguments?.text))) {
        taskPlan = AgentCore.recordAttempt(taskPlan, false, "Generated text contained placeholders");
        setActivePlan(taskPlan);
        forcedFeedback = "Generated text contains placeholders or draft markers. Use only evidence-backed final text.";
        history.push(forcedFeedback);
        pushLog("warn", "Текст с плейсхолдерами заблокирован.");
        continue;
      }

      if (tool.name === "type_text" && (!targetElement || !targetElement.editable)) {
        taskPlan = AgentCore.recordAttempt(taskPlan, false, "Selected target is not editable");
        setActivePlan(taskPlan);
        forcedFeedback = "The selected element is not editable. If you need to store internal facts, use record_progress. Otherwise choose a current element with editable=true.";
        history.push(forcedFeedback);
        pushLog("warn", "Ввод в неeditable-элемент заблокирован до выполнения.");
        continue;
      }

      try {
        const beforeFingerprint = stateFingerprint(state);
        const previousTabIds = await allTabIds();
        const result = await executeTool(tabId, tool, targetElement);
        tabId = await resolveActionTab(tabId, previousTabIds, workspaceTabIds, agentGroupId);
        await waitForTabComplete(tabId, 5000);
        workspaceState = await readWorkspaceState(tabId, workspaceTabIds);
        tabId = workspaceState.tabId;
        const nextState = workspaceState.state;
        const rawChanged = stateFingerprint(nextState) !== beforeFingerprint;
        const invalidDestination = tool.name === "go_to_url" && stateLooksNotFound(nextState);
        const changed = rawChanged && !invalidDestination;
        if (invalidDestination) failedNavigationUrls.add(normalizedUrl(tool.arguments?.url));
        taskPlan = AgentCore.recordAttempt(taskPlan, changed, invalidDestination ? "Navigation returned a not-found page" : "");
        setActivePlan(taskPlan);
        history.push(`Tool ${compactToolForHistory(tool)} => ${result}; state_changed=${changed}`);
        pushLog("result", result);
        lastAction = tool;
        lastResult = `${result}; state_changed=${changed}`;
        lastActionChanged = changed;
        state = nextState;
        if (changed && transactionInput) activeInputTransaction = transactionInput;

        if (!changed) {
          blockedActionSignatures.add(signature);
          if (targetElement) blockedClickTargets.add(elementSignature(targetElement));
          forcedFeedback = invalidDestination
            ? "The destination is a not-found page. Do not reconstruct private paths; use a visible or recorded link."
            : "The action executed but produced no observable browser-state change. Do not repeat it; choose another route for the current step.";
          pushLog("warn", invalidDestination ? "Переход привёл на несуществующую страницу." : "Действие выполнено, но состояние не изменилось.");
        }
      } catch (error) {
        const errorMessage = String(error?.message || error);
        const errorSignature = `${signature}:${errorMessage}`;
        const errorCount = (errorCounts.get(errorSignature) || 0) + 1;
        errorCounts.set(errorSignature, errorCount);
        blockedActionSignatures.add(signature);
        if (targetElement) blockedClickTargets.add(elementSignature(targetElement));
        taskPlan = AgentCore.recordAttempt(taskPlan, false, errorMessage);
        setActivePlan(taskPlan);
        lastAction = tool;
        lastResult = `Tool failed: ${errorMessage}`;
        lastActionChanged = false;
        forcedFeedback = "The selected action failed. Re-observe current elements and choose a different route for the same plan step.";
        history.push(`${forcedFeedback} Error: ${errorMessage}`);
        pushLog("error", errorMessage);
        if (errorCount > MAX_SAME_ERRORS) {
          const reason = `The same action error repeated ${errorCount} times: ${errorMessage}`;
          taskPlan = recoverCurrentPlanStep(taskPlan, reason, history);
          if (!taskPlan) return;
          lastAction = null;
          lastResult = "";
          lastActionChanged = false;
          forcedFeedback = "The same error repeated. Continue the same fixed plan step through a different visible route; blocked actions remain unavailable.";
        }
      }
    }
    pushLog("warn", "Достигнут лимит шагов.");
  } catch (error) {
    pushLog("error", String(error?.message || error));
  } finally {
    running = false;
    stopRequested = false;
    broadcastState();
  }
}

async function listMicrophones() {
  const result = await sendNative(
    { type: "list_microphones" },
    { timeoutMs: 5000, timeoutMessage: "Не удалось получить список микрофонов за 5 секунд" }
  );
  return { devices: result.devices || [], defaultDeviceId: result.default_device_id || "" };
}

async function startVoiceRecording(requestId, inputDevice) {
  const result = await sendNative(
    { type: "start_voice", request_id: requestId, input_device: inputDevice || "", max_seconds: 300 },
    { timeoutMs: 10000, timeoutMessage: "Микрофон не начал запись за 10 секунд" }
  );
  return { meta: result.meta || {} };
}

async function stopVoiceRecording(requestId) {
  const result = await sendNative(
    { type: "stop_voice", request_id: requestId },
    {
      timeoutMs: VOICE_NATIVE_TIMEOUT_MS,
      disconnectOnTimeout: true,
      timeoutMessage: "Микрофон не вернул распознавание за 300 секунд. Native-host перезапущен, нажми «Микрофон» ещё раз."
    }
  );
  return { text: result.text || "", meta: result.meta || {} };
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "overlay") {
    overlayPorts.add(port);
    port.onDisconnect.addListener(() => overlayPorts.delete(port));
    safePostPort(port, { type: "popup_visibility", popupOpen: popupPorts.size > 0 });
    broadcastState();
  } else if (port.name === "popup") {
    popupPorts.add(port);
    broadcastOverlayVisibility();
    port.onDisconnect.addListener(() => {
      popupPorts.delete(port);
      broadcastOverlayVisibility();
    });
  } else {
    return;
  }
  port.onMessage.addListener(async (message) => {
    try {
      if (message.type === "get_state") {
        broadcastState();
      } else if (message.type === "start_task") {
        runAgentTask(String(message.task || "").trim());
      } else if (message.type === "stop") {
        stopRequested = true;
      } else if (message.type === "reset_usage") {
        totals = emptyUsageTotals();
        taskTotals = emptyUsageTotals();
        usageByRole = emptyUsageByRole();
        lastUsage = { ...emptyUsageTotals(), role: "" };
        broadcastState();
      } else if (message.type === "get_microphones") {
        try {
          const result = await listMicrophones();
          safePostPort(port, { type: "microphones", devices: result.devices, defaultDeviceId: result.defaultDeviceId });
        } catch (error) {
          const errorMessage = String(error && error.message ? error.message : error);
          safePostPort(port, { type: "microphones", devices: [], defaultDeviceId: "", error: errorMessage });
          pushLog("error", errorMessage);
        }
      } else if (message.type === "record_voice") {
        const requestId = String(message.requestId || "");
        activeVoiceRequestId = requestId;
        pushLog("tool", "Микрофон: запись началась.");
        try {
          const voice = await startVoiceRecording(requestId, message.inputDevice);
          if (activeVoiceRequestId === requestId) {
            pushLog("tool", `Микрофон: ${voice.meta.transcriber || "local"} ${voice.meta.model || ""}, ручная остановка.`);
            safePostPort(port, { type: "voice_started", requestId });
          }
        } catch (error) {
          const errorMessage = String(error && error.message ? error.message : error);
          if (activeVoiceRequestId === requestId) {
            safePostPort(port, { type: "voice_error", requestId, error: errorMessage });
            pushLog("error", errorMessage);
            activeVoiceRequestId = null;
          }
        }
      } else if (message.type === "stop_voice") {
        const requestId = String(message.requestId || "");
        if (activeVoiceRequestId !== requestId) return;
        pushLog("tool", "Микрофон: запись остановлена, распознаю.");
        try {
          const voice = await stopVoiceRecording(requestId);
          const text = voice.text || "";
          if (activeVoiceRequestId === requestId) {
            if (voice.meta?.max_level !== undefined) {
              pushLog("tool", `Микрофон: ${voice.meta.transcriber || "local"} ${voice.meta.model || ""}, уровень ${voice.meta.max_level}, ${voice.meta.sample_rate || ""} Hz`);
            }
            pushLog(text ? "result" : "warn", text ? `Микрофон распознал: ${text}` : "Микрофон не распознал речь.");
            safePostPort(port, { type: "voice_text", requestId, text });
          }
        } catch (error) {
          const errorMessage = String(error && error.message ? error.message : error);
          if (activeVoiceRequestId === requestId) {
            safePostPort(port, { type: "voice_error", requestId, error: errorMessage });
            pushLog("error", errorMessage);
          }
        } finally {
          if (activeVoiceRequestId === requestId) activeVoiceRequestId = null;
        }
      } else if (message.type === "cancel_voice") {
        if (!message.requestId || activeVoiceRequestId === String(message.requestId)) {
          sendNative({ type: "cancel_voice", request_id: String(message.requestId || activeVoiceRequestId || "") }, { timeoutMs: 3000 }).catch(() => {});
          activeVoiceRequestId = null;
          disconnectNative();
          pushLog("warn", "Микрофон: запись отменена.");
        }
      }
    } catch (error) {
      pushLog("error", String(error && error.message ? error.message : error));
    }
  });
  broadcastState();
});
