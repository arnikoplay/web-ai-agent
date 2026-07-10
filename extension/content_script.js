(() => {
  if (window.__webAiAgentContentInstalled) {
    return;
  }
  window.__webAiAgentContentInstalled = true;
  let forcedInteractionLayer = null;

  function isVisible(element) {
    if (!element || !(element instanceof Element)) return false;
    const style = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== "none" &&
      style.visibility !== "hidden" &&
      Number(style.opacity || "1") > 0 &&
      element.getClientRects().length > 0 &&
      rect.width > 0 &&
      rect.height > 0;
  }

  function belongsToAgentOverlay(element) {
    let current = element;
    for (let depth = 0; current && depth < 5; depth += 1) {
      if (current.id === "__web_ai_agent_overlay_host") return true;
      const root = current.getRootNode?.();
      if (root instanceof ShadowRoot && root.host && root.host !== current) {
        current = root.host;
      } else {
        current = current.parentElement;
      }
    }
    return false;
  }

  function viewportHitPoints(element) {
    const rect = element.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const right = Math.min(window.innerWidth - 1, rect.right - 1);
    const top = Math.max(0, rect.top);
    const bottom = Math.min(window.innerHeight - 1, rect.bottom - 1);
    if (right < left || bottom < top) return [];
    const width = right - left;
    const height = bottom - top;
    return [
      [left + width / 2, top + height / 2],
      [left + width * 0.2, top + height * 0.2],
      [left + width * 0.8, top + height * 0.2],
      [left + width * 0.2, top + height * 0.8],
      [left + width * 0.8, top + height * 0.8]
    ];
  }

  function exposureAtViewportPoints(element) {
    const points = viewportHitPoints(element);
    if (!points.length) return { exposed: true, coveringElement: null };
    let coveringElement = null;
    for (const [x, y] of points) {
      const topElement = document.elementFromPoint(x, y);
      if (!topElement) continue;
      if (
        topElement === element ||
        element.contains(topElement) ||
        topElement.contains(element) ||
        belongsToAgentOverlay(topElement)
      ) {
        return { exposed: true, coveringElement: null };
      }
      coveringElement ||= topElement;
    }
    return { exposed: false, coveringElement };
  }

  function coveringInteractionLayer(element) {
    if (!element || belongsToAgentOverlay(element)) return null;
    const semanticLayer = element.closest("dialog,[role='dialog'],[aria-modal='true']");
    if (semanticLayer && isVisible(semanticLayer)) return semanticLayer;
    let current = element;
    let layer = null;
    const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
    while (current && current !== document.body && current !== document.documentElement) {
      const style = window.getComputedStyle(current);
      const rect = current.getBoundingClientRect();
      const area = Math.max(0, rect.width) * Math.max(0, rect.height);
      const zIndex = Number.parseInt(style.zIndex, 10);
      const positioned = ["fixed", "sticky", "absolute"].includes(style.position);
      if (positioned && area >= viewportArea * 0.2 && (Number.isFinite(zIndex) || style.position === "fixed")) {
        layer = current;
      }
      current = current.parentElement;
    }
    return layer;
  }

  function activeInteractionLayer() {
    if (
      forcedInteractionLayer &&
      forcedInteractionLayer.isConnected &&
      isVisible(forcedInteractionLayer) &&
      viewportHitPoints(forcedInteractionLayer).length
    ) {
      return forcedInteractionLayer;
    }
    forcedInteractionLayer = null;
    const layers = Array.from(document.querySelectorAll("dialog,[role='dialog'],[aria-modal='true']"))
      .filter((element) => {
        if (!isVisible(element) || !viewportHitPoints(element).length || belongsToAgentOverlay(element)) return false;
        if (element.getAttribute("aria-modal") === "true") return true;
        if (element instanceof HTMLDialogElement && element.open) return true;
        const rect = element.getBoundingClientRect();
        const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
        const centerElement = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
        const ownsCenter = Boolean(centerElement && (centerElement === element || element.contains(centerElement)));
        return element.getAttribute("role") === "dialog" && rect.width * rect.height >= viewportArea * 0.03 && ownsCenter;
      })
      .map((element, index) => {
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        const zIndex = Number.parseInt(style.zIndex, 10);
        return {
          element,
          score: (Number.isFinite(zIndex) ? zIndex : 0) * 1_000_000 + rect.width * rect.height + index
        };
      })
      .sort((left, right) => right.score - left.score);
    return layers[0]?.element || null;
  }

  function accessibleName(element) {
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const label = document.getElementById(labelledBy);
      if (label && label.innerText.trim()) return label.innerText.trim();
    }
    const labels = element.labels ? Array.from(element.labels).map((label) => label.innerText.trim()).filter(Boolean) : [];
    return element.getAttribute("aria-label") ||
      element.getAttribute("title") ||
      element.getAttribute("placeholder") ||
      labels.join(" ") ||
      element.innerText ||
      element.textContent ||
      "";
  }

  function isEditableElement(element) {
    if (element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement) return true;
    if (element instanceof HTMLInputElement) {
      const type = String(element.getAttribute("type") || "text").toLowerCase();
      return !["button", "submit", "reset", "checkbox", "radio", "file", "image", "hidden"].includes(type);
    }
    return element.isContentEditable ||
      element.getAttribute("contenteditable") === "true" ||
      element.getAttribute("role") === "textbox" ||
      element.getAttribute("aria-multiline") === "true";
  }

  function isEnabledElement(element) {
    return !element.matches(":disabled") && element.getAttribute("aria-disabled") !== "true";
  }

  function elementValue(element) {
    if ("value" in element) return String(element.value || "");
    if (element.isContentEditable || element.getAttribute("contenteditable") === "true") {
      return element.innerText || element.textContent || "";
    }
    return "";
  }

  function compactText(value, limit = 140) {
    return String(value || "").slice(0, Math.max(limit * 5, 500)).replace(/\s+/g, " ").trim().slice(0, limit);
  }

  function collectHeadingCandidates(interactionLayer = null) {
    return Array.from(document.querySelectorAll("h1,h2,h3,h4,h5,h6,[role='heading']"))
      .filter((element) => (
        isVisible(element) &&
        isEnabledElement(element) &&
        !belongsToAgentOverlay(element) &&
        (!interactionLayer || interactionLayer.contains(element))
      ))
      .slice(0, 160)
      .map((heading) => ({
        text: compactText(heading.innerText || heading.textContent, 140),
        rect: heading.getBoundingClientRect()
      }))
      .filter((item) => item.text);
  }

  function nearestHeading(element, headingCandidates = []) {
    let current = element;
    for (let depth = 0; current && depth < 6; depth += 1, current = current.parentElement) {
      const heading = Array.from(current.children || [])
        .find((child) => child.matches?.("h1,h2,h3,h4,h5,h6,[role='heading']") && isVisible(child));
      if (heading && heading !== element && isVisible(heading)) {
        const text = compactText(heading.innerText || heading.textContent, 100);
        if (text) return text;
      }
    }

    const elementRect = element.getBoundingClientRect();
    const headings = headingCandidates
      .map((item) => ({
        text: item.text,
        distance: Math.abs(item.rect.top - elementRect.top) + Math.abs(item.rect.left - elementRect.left)
      }))
      .sort((a, b) => a.distance - b.distance);
    return headings[0]?.text || "";
  }

  function semanticContext(element, headingCandidates = []) {
    const container = element.closest("form,[role='form'],dialog,[role='dialog'],section,article,main,aside,nav,li,tr");
    const rect = element.getBoundingClientRect();
    const containerText = container && container !== element
      ? compactText(container.innerText || container.textContent, 180)
      : "";
    const parentText = element.parentElement && element.parentElement !== container
      ? compactText(element.parentElement.innerText || element.parentElement.textContent, 140)
      : "";

    return {
      heading: nearestHeading(element, headingCandidates),
      containerTag: container?.tagName?.toLowerCase() || "",
      containerRole: container?.getAttribute?.("role") || "",
      containerText,
      parentText,
      position: {
        x: Math.round(rect.left),
        y: Math.round(rect.top),
        w: Math.round(rect.width),
        h: Math.round(rect.height)
      }
    };
  }

  function interactiveSelector() {
    return [
      "a",
      "button",
      "input",
      "textarea",
      "select",
      "[role='button']",
      "[role='link']",
      "[role='textbox']",
      "[role='combobox']",
      "[role='searchbox']",
      "[contenteditable='true']",
      "[contenteditable='plaintext-only']",
      "[aria-multiline='true']",
      "[onclick]"
    ].join(", ");
  }

  function viewportElementScore(element, index) {
    const rect = element.getBoundingClientRect();
    const inViewport = rect.bottom >= 0 && rect.top <= window.innerHeight && rect.right >= 0 && rect.left <= window.innerWidth;
    const centerDistance = Math.abs(rect.top + rect.height / 2 - window.innerHeight / 2) +
      Math.abs(rect.left + rect.width / 2 - window.innerWidth / 2);
    const inDialog = Boolean(element.closest("dialog,[role='dialog'],[aria-modal='true']"));
    return (inViewport ? 1_000_000 : 0) +
      (inDialog ? 100_000 : 0) +
      (isEditableElement(element) ? 20_000 : 0) -
      centerDistance -
      index / 1000;
  }

  function collectViewportText(interactionLayer = null) {
    const chunks = [];
    const seen = new Set();
    const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    let inspected = 0;
    while (node && inspected < 2500) {
      const currentNode = node;
      node = walker.nextNode();
      inspected += 1;
      const element = currentNode.parentElement;
      if (
        !element ||
        !isVisible(element) ||
        belongsToAgentOverlay(element) ||
        (interactionLayer && !interactionLayer.contains(element))
      ) {
        continue;
      }
      const range = document.createRange();
      range.selectNodeContents(currentNode);
      const rect = range.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) continue;
      const text = compactText(currentNode.textContent, 320);
      const key = text.toLowerCase();
      if (text && !seen.has(key)) {
        seen.add(key);
        chunks.push(text);
      }
      if (chunks.join(" ").length >= 3500) break;
    }
    for (const element of Array.from(document.querySelectorAll("input,textarea,select,[contenteditable='true']")).slice(0, 300)) {
      if (
        !isVisible(element) ||
        belongsToAgentOverlay(element) ||
        (interactionLayer && !interactionLayer.contains(element)) ||
        (!interactionLayer && !exposureAtViewportPoints(element).exposed)
      ) continue;
      const rect = element.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight || rect.right < 0 || rect.left > window.innerWidth) continue;
      const text = compactText(`${accessibleName(element)} ${elementValue(element)}`, 320);
      const key = text.toLowerCase();
      if (text && !seen.has(key)) chunks.push(text);
    }
    return chunks.join(" | ").slice(0, 4000);
  }

  function collectState() {
    document.querySelectorAll("[data-agent-id]").forEach((element) => {
      element.removeAttribute("data-agent-id");
    });
    const interactionLayer = activeInteractionLayer();
    const headingCandidates = collectHeadingCandidates(interactionLayer);
    const nodes = Array.from(document.querySelectorAll(interactiveSelector()))
      .filter((element) => (
        isVisible(element) &&
        isEnabledElement(element) &&
        !belongsToAgentOverlay(element) &&
        (interactionLayer ? interactionLayer.contains(element) : exposureAtViewportPoints(element).exposed)
      ))
      .map((element, index) => ({ element, score: viewportElementScore(element, index) }))
      .sort((left, right) => right.score - left.score)
      .map((item) => item.element);
    let id = 1;
    const elements = [];

    for (const element of nodes) {
      const agentId = String(id++);
      element.setAttribute("data-agent-id", agentId);
      const editable = isEditableElement(element);
      elements.push({
        id: Number(agentId),
        tag: element.tagName.toLowerCase(),
        role: element.getAttribute("role") || "",
        name: accessibleName(element).replace(/\s+/g, " ").trim().slice(0, 220),
        value: elementValue(element).replace(/\s+/g, " ").trim().slice(0, editable ? 2400 : 220),
        href: element.href || "",
        type: element.getAttribute("type") || "",
        editable,
        context: semanticContext(element, headingCandidates)
      });
      if (elements.length >= 240) break;
    }

    const viewportText = collectViewportText(interactionLayer);
    const pageText = compactText((interactionLayer || document.body)?.innerText || "", 5000);
    const layerName = interactionLayer ? compactText(accessibleName(interactionLayer), 180) : "";
    return {
      url: location.href,
      title: document.title,
      text: `${interactionLayer ? `Активный модальный слой: ${layerName || "без названия"}\n\n` : ""}Текст текущей области: ${viewportText || "нет"}\n\nНачало страницы: ${pageText}`.slice(0, 8000),
      elements,
      viewport: {
        scrollX: Math.round(window.scrollX),
        scrollY: Math.round(window.scrollY),
        width: Math.round(window.innerWidth),
        height: Math.round(window.innerHeight)
      }
    };
  }

  function semanticTargetScore(element, expected) {
    if (!expected || typeof expected !== "object") return 0;
    const context = semanticContext(element);
    const actualName = compactText(accessibleName(element), 220).toLowerCase();
    const expectedName = compactText(expected.name, 220).toLowerCase();
    const actualHref = compactText(element.href, 400).toLowerCase();
    const expectedHref = compactText(expected.href, 400).toLowerCase();
    let score = 0;
    if (expected.tag && element.tagName.toLowerCase() === String(expected.tag).toLowerCase()) score += 2;
    if (expected.role && element.getAttribute("role") === expected.role) score += 2;
    if (expectedName && actualName === expectedName) score += 8;
    else if (expectedName && actualName && (actualName.includes(expectedName) || expectedName.includes(actualName))) score += 4;
    if (expectedHref && actualHref === expectedHref) score += 8;
    if (Boolean(expected.editable) === isEditableElement(element)) score += 1;
    if (expected.context?.heading && compactText(context.heading, 100) === compactText(expected.context.heading, 100)) score += 3;
    if (expected.context?.containerText && compactText(context.containerText, 180) === compactText(expected.context.containerText, 180)) score += 2;
    return score;
  }

  function targetById(elementId, expected = null) {
    const candidates = Array.from(document.querySelectorAll(`[data-agent-id="${Number(elementId)}"]`));
    let target = candidates.find((element) => isVisible(element)) || candidates[0];
    if ((!target || !isVisible(target)) && expected) {
      const interactionLayer = activeInteractionLayer();
      const semanticMatches = Array.from(document.querySelectorAll(interactiveSelector()))
        .filter((element) => (
          isVisible(element) &&
          isEnabledElement(element) &&
          !belongsToAgentOverlay(element) &&
          (!interactionLayer || interactionLayer.contains(element))
        ))
        .map((element) => ({ element, score: semanticTargetScore(element, expected) }))
        .sort((left, right) => right.score - left.score);
      if (semanticMatches[0]?.score >= 6) target = semanticMatches[0].element;
    }
    if (!target) throw new Error(`Element ${elementId} not found`);
    if (!isVisible(target)) throw new Error(`Element ${elementId} is not visible`);
    target.scrollIntoView({ block: "center", inline: "center", behavior: "auto" });
    return target;
  }

  function assertActionable(element) {
    if (element.matches(":disabled") || element.getAttribute("aria-disabled") === "true") {
      throw new Error("Element is disabled");
    }
    const exposure = exposureAtViewportPoints(element);
    if (!exposure.exposed) {
      forcedInteractionLayer = coveringInteractionLayer(exposure.coveringElement);
      const coveringName = exposure.coveringElement
        ? compactText(accessibleName(exposure.coveringElement), 100)
        : "";
      throw new Error(
        `Element is covered by an active page layer${coveringName ? `: ${coveringName}` : ""}. Re-observe and use controls from that layer.`
      );
    }
  }

  function setNativeValue(element, value) {
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
    if (descriptor && descriptor.set) {
      descriptor.set.call(element, value);
    } else {
      element.value = value;
    }
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function setEditableText(element, value, clearFirst) {
    element.focus();
    if (element.isContentEditable || element.getAttribute("contenteditable") === "true") {
      if (clearFirst) element.innerText = "";
      document.execCommand("insertText", false, value);
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
    if (element.getAttribute("role") === "textbox" || element.getAttribute("aria-multiline") === "true") {
      if (clearFirst) element.textContent = "";
      element.textContent = clearFirst ? value : `${element.textContent || ""}${value}`;
      element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: value }));
      element.dispatchEvent(new Event("change", { bubbles: true }));
      return;
    }
    document.execCommand("insertText", false, value);
  }

  async function executeTool(tool) {
    const args = tool.arguments || {};
    if (tool.name === "click") {
      const element = targetById(args.element_id, args.expected_target);
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (!isVisible(element)) throw new Error(`Element ${args.element_id} became invisible`);
      assertActionable(element);
      element.click();
      return `Clicked element ${args.element_id}.`;
    }
    if (tool.name === "type_text") {
      const element = targetById(args.element_id, args.expected_target);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      if (!isEditableElement(element)) throw new Error(`Element ${args.element_id} is not editable`);
      assertActionable(element);
      element.focus();
      const text = String(args.text || "");
      if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
        const nextValue = args.clear_first ? text : `${element.value || ""}${text}`;
        setNativeValue(element, nextValue);
      } else {
        setEditableText(element, text, Boolean(args.clear_first));
      }
      return `Typed text into element ${args.element_id}.`;
    }
    if (tool.name === "press_key") {
      const key = String(args.key || "Enter");
      const eventOptions = { key, code: key, bubbles: true, cancelable: true };
      const target = document.activeElement || document.body;
      target.dispatchEvent(new KeyboardEvent("keydown", eventOptions));
      target.dispatchEvent(new KeyboardEvent("keyup", eventOptions));
      return `Pressed ${key}.`;
    }
    if (tool.name === "scroll") {
      const direction = args.direction === "up" ? -1 : 1;
      window.scrollBy({ top: direction * Math.max(700, Math.floor(window.innerHeight * 0.85)), behavior: "smooth" });
      return `Scrolled ${args.direction || "down"}.`;
    }
    throw new Error(`Unsupported content tool: ${tool.name}`);
  }

  function createAgentOverlay() {
    if (!/^https?:|^file:/i.test(location.protocol)) return;
    if (document.getElementById("__web_ai_agent_overlay_host")) return;

    const host = document.createElement("div");
    host.id = "__web_ai_agent_overlay_host";
    host.style.position = "fixed";
    host.style.right = "18px";
    host.style.bottom = "18px";
    host.style.zIndex = "2147483647";
    document.documentElement.appendChild(host);

    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      :host { all: initial; }
      * { box-sizing: border-box; }
      .agent {
        width: 318px;
        border: 1px solid rgba(243, 234, 216, 0.16);
        border-radius: 10px;
        background: #11110f;
        color: #f3ead8;
        box-shadow: 0 24px 70px rgba(0, 0, 0, 0.38);
        font: 13px/1.35 "Segoe UI", system-ui, sans-serif;
        overflow: hidden;
      }
      .agent.collapsed { width: auto; }
      .agent.collapsed .body { display: none; }
      .head {
        display: grid;
        grid-template-columns: 1fr auto auto;
        align-items: center;
        gap: 8px;
        padding: 9px 10px;
        background: #211f18;
      }
      .title { font-weight: 800; }
      .status { color: #3fd0a0; font-size: 11px; }
      button, textarea, select { font: inherit; }
      button {
        border: 0;
        border-radius: 7px;
        cursor: pointer;
        color: #f3ead8;
      }
      .icon-btn {
        width: 30px;
        height: 30px;
        background: #2a261d;
      }
      .body { padding: 10px; }
      textarea {
        width: 100%;
        min-height: 76px;
        resize: vertical;
        border: 1px solid rgba(243, 234, 216, 0.14);
        border-radius: 8px;
        padding: 9px;
        background: #0d0d0b;
        color: #f3ead8;
        outline: none;
      }
      .actions {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 8px;
        margin-top: 8px;
      }
      .mic { background: #216e58; }
      .mic.recording { background: #8c3f34; }
      .mic.waiting { opacity: 0.78; pointer-events: none; }
      .mic svg {
        width: 18px;
        height: 18px;
        flex: 0 0 auto;
      }
      .send { background: #d7ad55; color: #090908; }
      .action {
        min-height: 38px;
        font-weight: 800;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 8px;
      }
      .mic-row {
        display: grid;
        grid-template-columns: 20px 1fr auto;
        align-items: center;
        gap: 6px;
        margin-top: 8px;
        padding: 6px;
        border: 1px solid rgba(243, 234, 216, 0.12);
        border-radius: 8px;
        background: #0d0d0b;
      }
      .mic-row svg { width: 18px; height: 18px; }
      select {
        min-width: 0;
        border: 0;
        background: transparent;
        color: #f3ead8;
        font-size: 11px;
        outline: none;
      }
      option { background: #11110f; color: #f3ead8; }
      .refresh {
        padding: 4px 6px;
        background: #2a261d;
        font-size: 11px;
      }
      .hint {
        min-height: 18px;
        margin-top: 8px;
        color: #a99f8b;
        font-size: 11px;
      }
      .log {
        max-height: 92px;
        overflow: auto;
        margin-top: 8px;
        padding: 7px;
        border-radius: 7px;
        background: #0d0d0b;
        color: rgba(243, 234, 216, 0.82);
        font: 11px/1.32 Consolas, monospace;
      }
      .line { margin-bottom: 4px; }
      .line.error { color: #ff9a86; }
      .line.warn { color: #f0d27a; }
    `;

    const root = document.createElement("section");
    root.className = "agent";
    root.innerHTML = `
      <div class="head">
        <div>
          <div class="title">Web AI Agent</div>
          <div class="status">готов</div>
        </div>
        <button class="icon-btn stop" type="button" title="Стоп">■</button>
        <button class="icon-btn toggle" type="button" title="Свернуть">−</button>
      </div>
      <div class="body">
        <textarea class="task" placeholder="Например: включи ютьюб"></textarea>
        <div class="actions">
          <button class="action mic" type="button"></button>
          <button class="action send" type="button">Отправить</button>
        </div>
        <div class="mic-row">
          <svg viewBox="0 0 32 32" aria-hidden="true">
            <rect x="2" y="2" width="28" height="28" rx="8" fill="#216e58"></rect>
            <path d="M16 6c-3 0-5 2-5 5v6c0 3 2 5 5 5s5-2 5-5v-6c0-3-2-5-5-5Z" fill="#f3ead8"></path>
            <path d="M8 15v2c0 5 3 8 8 8s8-3 8-8v-2" fill="none" stroke="#f3ead8" stroke-width="2.4" stroke-linecap="round"></path>
          </svg>
          <select class="mic-select" aria-label="Выбор микрофона">
            <option value="">Микрофон Windows по умолчанию</option>
          </select>
          <button class="refresh" type="button">Обн.</button>
        </div>
        <div class="hint">Команды открываются в новой вкладке. Панель появится поверх сайта.</div>
        <div class="log"></div>
      </div>
    `;
    shadow.append(style, root);

    const port = chrome.runtime.connect({ name: "overlay" });
    const taskInput = root.querySelector(".task");
    const sendBtn = root.querySelector(".send");
    const micBtn = root.querySelector(".mic");
    const stopBtn = root.querySelector(".stop");
    const toggleBtn = root.querySelector(".toggle");
    const statusEl = root.querySelector(".status");
    const hintEl = root.querySelector(".hint");
    const logEl = root.querySelector(".log");
    const micSelect = root.querySelector(".mic-select");
    const refreshBtn = root.querySelector(".refresh");

    let logs = [];
    let recording = false;
    let voiceRequestId = 0;
    let voiceTimer = null;
    let voiceTicker = null;
    let voiceStartedAt = 0;
    let selectedMicrophoneId = "";
    let microphoneDevices = [];
    const micIcon = `
      <svg viewBox="0 0 32 32" aria-hidden="true">
        <rect x="2" y="2" width="28" height="28" rx="8" fill="rgba(243,234,216,0.14)"></rect>
        <path d="M16 6c-3 0-5 2-5 5v6c0 3 2 5 5 5s5-2 5-5v-6c0-3-2-5-5-5Z" fill="#f3ead8"></path>
        <path d="M8 15v2c0 5 3 8 8 8s8-3 8-8v-2" fill="none" stroke="#f3ead8" stroke-width="2.4" stroke-linecap="round"></path>
      </svg>`;
    const stopIcon = `
      <svg viewBox="0 0 32 32" aria-hidden="true">
        <rect x="2" y="2" width="28" height="28" rx="8" fill="rgba(243,234,216,0.14)"></rect>
        <rect x="10" y="10" width="12" height="12" rx="2" fill="#f3ead8"></rect>
      </svg>`;

    function send(message) {
      port.postMessage(message);
    }

    function setMicButton(state) {
      if (state === "recording") {
        micBtn.innerHTML = `${stopIcon}<span>Стоп</span>`;
        micBtn.classList.add("recording");
        micBtn.classList.remove("waiting");
        return;
      }
      if (state === "waiting") {
        micBtn.innerHTML = `${stopIcon}<span>Распознаю</span>`;
        micBtn.classList.add("recording", "waiting");
        return;
      }
      micBtn.innerHTML = `${micIcon}<span>Микрофон</span>`;
      micBtn.classList.remove("recording", "waiting");
    }

    function renderLogs() {
      logEl.innerHTML = "";
      for (const line of logs.slice(-12)) {
        const div = document.createElement("div");
        div.className = `line ${line.level || "info"}`;
        div.textContent = `${line.at || ""} [${line.level || "info"}] ${line.message || ""}`;
        logEl.appendChild(div);
      }
      logEl.scrollTop = logEl.scrollHeight;
    }

    function localLog(level, message) {
      logs.push({ level, message, at: new Date().toLocaleTimeString() });
      renderLogs();
    }

    function selectedMicrophoneName() {
      if (!selectedMicrophoneId) return "микрофон Windows по умолчанию";
      const device = microphoneDevices.find((item) => String(item.id) === String(selectedMicrophoneId));
      return device?.name || "выбранный микрофон";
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

      selectedMicrophoneId = !previous || microphoneDevices.some((device) => String(device.id) === String(previous)) ? previous : "";
      micSelect.value = selectedMicrophoneId;
      if (!recording) hintEl.textContent = `Используется: ${selectedMicrophoneName()}.`;
    }

    function finishVoice() {
      recording = false;
      if (voiceTimer) clearTimeout(voiceTimer);
      if (voiceTicker) clearInterval(voiceTicker);
      voiceTimer = null;
      voiceTicker = null;
      setMicButton("idle");
    }

    function runTask() {
      const task = taskInput.value.trim();
      if (!task) return;
      send({ type: "start_task", task });
      hintEl.textContent = "Команда отправлена. Новая задача откроется в новой вкладке.";
      localLog("user", `> ${task}`);
    }

    function startVoice() {
      if (recording) {
        setMicButton("waiting");
        if (voiceTicker) clearInterval(voiceTicker);
        voiceTicker = null;
        send({ type: "stop_voice", requestId: String(voiceRequestId) });
        hintEl.textContent = "Запись остановлена. Распознаю команду.";
        return;
      }
      recording = true;
      voiceRequestId += 1;
      voiceStartedAt = Date.now();
      setMicButton("recording");
      hintEl.textContent = `Микрофон пишет: ${selectedMicrophoneName()}. Нажми «Стоп», чтобы закончить.`;
      localLog("tool", "Микрофон пишет. Нажми «Стоп», чтобы закончить.");
      voiceTicker = setInterval(() => {
        if (!recording) return;
        const seconds = Math.max(1, Math.round((Date.now() - voiceStartedAt) / 1000));
        hintEl.textContent = `Запись ${seconds} сек. Нажми «Стоп», чтобы закончить.`;
      }, 1000);
      voiceTimer = setTimeout(() => {
        if (!recording) return;
        send({ type: "cancel_voice", requestId: String(voiceRequestId) });
        finishVoice();
        hintEl.textContent = "Запись отменена: достигнут аварийный лимит 300 секунд.";
        localLog("error", "Запись отменена: достигнут аварийный лимит 300 секунд.");
      }, 300000);
      send({ type: "record_voice", requestId: String(voiceRequestId), inputDevice: selectedMicrophoneId });
    }

    sendBtn.addEventListener("click", runTask);
    taskInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) runTask();
    });
    micBtn.addEventListener("click", startVoice);
    stopBtn.addEventListener("click", () => send({ type: "stop" }));
    toggleBtn.addEventListener("click", () => {
      root.classList.toggle("collapsed");
      toggleBtn.textContent = root.classList.contains("collapsed") ? "+" : "−";
    });
    refreshBtn.addEventListener("click", () => send({ type: "get_microphones" }));
    micSelect.addEventListener("change", () => {
      selectedMicrophoneId = micSelect.value;
      chrome.storage.local.set({ microphoneDeviceId: selectedMicrophoneId });
      hintEl.textContent = `Используется: ${selectedMicrophoneName()}.`;
    });

    port.onMessage.addListener((message) => {
      if (message.type === "state") {
        statusEl.textContent = message.running ? "работает" : "готов";
        logs = message.logs || logs;
        renderLogs();
      } else if (message.type === "log") {
        logs.push(message.line);
        renderLogs();
      } else if (message.type === "microphones") {
        if (message.error) {
          localLog("error", `Микрофоны недоступны: ${message.error}`);
          return;
        }
        renderMicrophones(message.devices || [], message.defaultDeviceId || "");
      } else if (message.type === "voice_started") {
        if (String(message.requestId || "") !== String(voiceRequestId)) return;
        setMicButton("recording");
      } else if (message.type === "voice_text") {
        if (String(message.requestId || "") !== String(voiceRequestId)) return;
        finishVoice();
        const text = String(message.text || "").trim();
        if (!text) {
          hintEl.textContent = "Речь не распознана.";
          localLog("warn", "Речь не распознана.");
          return;
        }
        taskInput.value = text;
        hintEl.textContent = `Распознано: ${text}`;
        send({ type: "start_task", task: text });
      } else if (message.type === "voice_error") {
        if (String(message.requestId || "") !== String(voiceRequestId)) return;
        finishVoice();
        hintEl.textContent = `Ошибка микрофона: ${message.error || "не удалось записать звук"}`;
        localLog("error", hintEl.textContent);
      } else if (message.type === "popup_visibility") {
        host.style.display = message.popupOpen ? "none" : "";
      }
    });

    chrome.storage.local.get(["microphoneDeviceId"], (items) => {
      selectedMicrophoneId = String(items.microphoneDeviceId || "");
      send({ type: "get_microphones" });
    });
    setMicButton("idle");
    send({ type: "get_state" });
  }

  createAgentOverlay();

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    (async () => {
      if (message?.type === "get_state") {
        sendResponse({ ok: true, state: collectState() });
        return;
      }
      if (message?.type === "execute_tool") {
        const result = await executeTool(message.tool || {});
        sendResponse({ ok: true, result });
        return;
      }
      sendResponse({ ok: false, error: "Unknown content message" });
    })().catch((error) => {
      sendResponse({ ok: false, error: String(error && error.message ? error.message : error) });
    });
    return true;
  });
})();
