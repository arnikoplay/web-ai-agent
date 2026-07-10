(function initAgentCore(root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.AgentCore = api;
})(typeof self !== "undefined" ? self : globalThis, () => {
  "use strict";

  const PLAN_VERSION = 4;
  const DEFAULT_MAX_ATTEMPTS = 8;

  function compact(value, limit = 500) {
    return String(value || "").replace(/\s+/g, " ").trim().slice(0, limit);
  }

  function clampInteger(value, minimum, maximum, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.max(minimum, Math.min(maximum, Math.round(number)));
  }

  function fallbackSteps(task) {
    return [
      {
        id: "inspect",
        objective: "Inspect the current browser state and identify the safest route to the requested result.",
        success_evidence: ["A relevant page or interface for the task is visibly available."],
        kind: "observe"
      },
      {
        id: "execute",
        objective: compact(task, 800) || "Complete the requested browser task.",
        success_evidence: ["Visible browser evidence shows that the requested result was produced."],
        kind: "act"
      },
      {
        id: "verify",
        objective: "Verify every requested outcome and report only evidence-backed completion.",
        success_evidence: ["All requested outcomes have visible or recorded evidence."],
        kind: "verify"
      }
    ];
  }

  function normalizeEvidence(value) {
    const source = Array.isArray(value) ? value : [value];
    return source.map((item) => compact(item, 300)).filter(Boolean).slice(0, 5);
  }

  function normalizeRequiredOutputs(value) {
    if (!Array.isArray(value)) return [];
    return value.slice(0, 6).map((raw, index) => {
      const item = raw && typeof raw === "object" ? raw : { name: raw };
      return {
        name: compact(item.name || `output_${index + 1}`, 100),
        count: clampInteger(item.count, 1, 50, 1),
        fields: normalizeEvidence(item.fields).slice(0, 8)
      };
    }).filter((item) => item.name);
  }

  function normalizePlan(rawPlan, task, revision = 0) {
    const source = rawPlan && typeof rawPlan === "object" ? rawPlan : {};
    const rawSteps = Array.isArray(source.steps) && source.steps.length
      ? source.steps.slice(0, 10)
      : fallbackSteps(task);
    const usedIds = new Set();
    const steps = rawSteps.map((rawStep, index) => {
      const item = rawStep && typeof rawStep === "object" ? rawStep : { objective: rawStep };
      const baseId = compact(item.id || `step_${index + 1}`, 60)
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "_") || `step_${index + 1}`;
      let id = baseId;
      let suffix = 2;
      while (usedIds.has(id)) id = `${baseId}_${suffix++}`;
      usedIds.add(id);
      const evidence = normalizeEvidence(item.success_evidence || item.completion_evidence);
      return {
        id,
        objective: compact(item.objective || item.goal || `Complete task stage ${index + 1}.`, 700),
        success_evidence: evidence.length ? evidence : ["The current page visibly proves this stage is complete."],
        requiredOutputs: normalizeRequiredOutputs(item.required_outputs || item.requiredOutputs),
        kind: compact(item.kind || "act", 40).toLowerCase(),
        status: index === 0 ? "current" : "pending",
        attempts: 0,
        noProgress: 0,
        recoveries: 0,
        recoveryNotes: [],
        maxAttempts: clampInteger(item.max_attempts || item.maxAttempts, 4, 12, DEFAULT_MAX_ATTEMPTS),
        evidence: []
      };
    });
    return {
      version: PLAN_VERSION,
      goal: compact(source.goal || task, 1000),
      successDefinition: compact(source.success_definition || source.successDefinition, 1000),
      assumptions: normalizeEvidence(source.assumptions),
      steps,
      revision: clampInteger(source.revision, 0, 100, revision)
    };
  }

  function clonePlan(plan) {
    return JSON.parse(JSON.stringify(plan));
  }

  function currentStepIndex(plan) {
    if (!plan || !Array.isArray(plan.steps)) return -1;
    let index = plan.steps.findIndex((step) => step.status === "current");
    if (index >= 0) return index;
    index = plan.steps.findIndex((step) => step.status === "pending");
    return index;
  }

  function currentStep(plan) {
    const index = currentStepIndex(plan);
    return index >= 0 ? plan.steps[index] : null;
  }

  function isComplete(plan) {
    return Boolean(plan?.steps?.length) && plan.steps.every((step) => step.status === "done" || step.status === "skipped");
  }

  function recordAttempt(plan, changed, error = "") {
    const next = clonePlan(plan);
    const step = currentStep(next);
    if (!step) return next;
    step.attempts += 1;
    step.noProgress = changed ? 0 : step.noProgress + 1;
    if (error) step.lastError = compact(error, 500);
    return next;
  }

  function requiredOutputProgress(ledger, step) {
    const requirements = step?.requiredOutputs || [];
    if (!requirements.length) {
      return { completed: 0, total: 0, done: true, groups: [] };
    }
    const facts = (ledger?.facts || []).filter((item) => item.step_id === step.id);
    const outputs = (ledger?.completedItems || []).filter((item) => (
      item.step_id === step.id && item.record_type === "output"
    ));
    const compositionStep = compact(step.kind, 40).toLowerCase() === "compose";
    const groups = requirements.map((requirement) => {
      const total = Number(requirement.count || 0);
      const fields = (requirement.fields || []).map((field) => compact(field, 80).toLowerCase());
      const needsItem = fields.some((field) => ["title", "url", "evidence", "content", "text", "selected", "status"].includes(field));
      const needsFact = fields.some((field) => ["key", "value", "source", "source_url"].includes(field));
      const validOutputs = outputs.filter((item) => fields.every((field) => {
        if (field === "title" || field === "url" || field === "evidence" || field === "status") {
          return Boolean(compact(item[field], field === "url" ? 2000 : 500));
        }
        if (field === "selected") return typeof item.selected === "boolean";
        if (field === "content" || field === "text") {
          const content = String(item[field] || item.content || item.text || "").trim();
          return content.length >= (compositionStep ? 80 : 20);
        }
        return true;
      }));
      let available;
      if (compositionStep || needsItem) {
        available = fields.includes("url")
          ? validOutputs.reduce((uniqueItems, item) => {
              if (item.url && !uniqueItems.some((existing) => sameResourceIdentity(existing.url, item.url))) {
                uniqueItems.push(item);
              }
              return uniqueItems;
            }, []).length
          : validOutputs.length;
      } else if (needsFact) {
        available = facts.length;
      } else {
        available = validOutputs.length + facts.length;
      }
      return {
        name: requirement.name,
        completed: Math.min(total, available),
        total
      };
    });
    const completed = groups.reduce((sum, group) => sum + group.completed, 0);
    const total = groups.reduce((sum, group) => sum + group.total, 0);
    return { completed, total, done: total === 0 || completed >= total, groups };
  }

  function advanceSatisfiedOutputStep(plan, ledger) {
    const result = { plan, advanced: false, reason: "" };
    const step = currentStep(plan);
    const stepKind = compact(step?.kind, 40).toLowerCase();
    if (!step || ["act", "finalize", "verify"].includes(stepKind)) {
      return result;
    }
    const index = currentStepIndex(plan);
    const hasNextStep = (plan?.steps || []).slice(index + 1).some((item) => item.status === "pending");
    if (!hasNextStep) return result;
    const progress = requiredOutputProgress(ledger, step);
    if (!progress.total || !progress.done) return result;
    const update = applyVerifier(plan, {
      current_plan_step_id: step.id,
      step_complete: true,
      step_evidence: [`Trusted required outputs complete (${progress.completed}/${progress.total}).`]
    });
    return {
      ...update,
      reason: `Trusted required outputs complete (${progress.completed}/${progress.total}).`
    };
  }

  function enforceRequiredOutputs(analysis, ledger, step) {
    if (!analysis || analysis.step_complete !== true || !step) return analysis;
    const progress = requiredOutputProgress(ledger, step);
    if (progress.done) return analysis;
    const missingSummary = progress.groups
      .filter((group) => group.completed < group.total)
      .map((group) => `${group.name}:${group.completed}/${group.total}`)
      .join(", ");
    return {
      ...analysis,
      step_complete: false,
      step_evidence: [],
      warnings: [
        ...(analysis.warnings || []),
        `Missing trusted required outputs (${missingSummary}).`
      ]
    };
  }

  function applyVerifier(plan, analysis) {
    const next = clonePlan(plan);
    const result = { plan: next, advanced: false, needsRecovery: false, reason: "" };
    if (!analysis || typeof analysis !== "object") return result;
    const index = currentStepIndex(next);
    if (index < 0) return result;
    const step = next.steps[index];
    const reportedId = compact(analysis.current_plan_step_id, 80);
    if (reportedId && reportedId !== step.id) return result;

    const evidence = normalizeEvidence(analysis.step_evidence);
    if (evidence.length) step.evidence = Array.from(new Set([...(step.evidence || []), ...evidence])).slice(-8);
    if (analysis.step_complete === true) {
      step.status = "done";
      result.advanced = true;
      const nextStep = next.steps.slice(index + 1).find((item) => item.status === "pending");
      if (nextStep) nextStep.status = "current";
    }
    if (analysis.step_route_failed === true) {
      result.needsRecovery = true;
      result.reason = compact(
        analysis.failure_reason || "Verifier reported that the current route failed.",
        500
      );
    }
    return result;
  }

  function needsRecovery(plan) {
    const step = currentStep(plan);
    if (!step) return { needed: false, reason: "" };
    if (step.noProgress >= 2) {
      return { needed: true, reason: `Current stage made no observable progress ${step.noProgress} times.` };
    }
    return { needed: false, reason: "" };
  }

  function canRecoverCurrentStep(plan, maximumRecoveries = 2) {
    const step = currentStep(plan);
    return Boolean(step) && Number(step.recoveries || 0) < maximumRecoveries;
  }

  function recoverCurrentStep(plan, reason = "") {
    const next = clonePlan(plan);
    const step = currentStep(next);
    if (!step) return next;
    step.recoveries = Number(step.recoveries || 0) + 1;
    step.recoveryNotes = [...(step.recoveryNotes || []), compact(reason, 500)].filter(Boolean).slice(-4);
    step.attempts = 0;
    step.noProgress = 0;
    if (reason) step.lastError = compact(reason, 500);
    return next;
  }

  function recordDurableProgress(plan) {
    const next = clonePlan(plan);
    const step = currentStep(next);
    if (!step) return next;
    step.noProgress = 0;
    step.recoveries = 0;
    step.recoveryNotes = [];
    delete step.lastError;
    return next;
  }

  function detectOscillation(pageKeys) {
    const keys = (pageKeys || []).filter(Boolean);
    if (keys.length >= 4) {
      const [a, b, c, d] = keys.slice(-4);
      if (a === c && b === d && a !== b) return true;
    }
    return false;
  }

  function chooseNewChildTab(tabs, currentTabId, previousTabIds) {
    const knownIds = previousTabIds instanceof Set ? previousTabIds : new Set(previousTabIds || []);
    const candidates = (tabs || []).filter((tab) => (
      tab?.id &&
      !knownIds.has(tab.id) &&
      tab.openerTabId === currentTabId
    ));
    return candidates.find((tab) => tab.active) || candidates[0] || null;
  }

  function isDestructiveElement(element) {
    if (!element) return false;
    const label = compact([
      element.name,
      element.value,
      element.role,
      element.type,
      element.context?.containerText,
      element.context?.parentText
    ].filter(Boolean).join(" "), 2500).toLowerCase();
    const href = String(element.href || "").trim().toLowerCase();
    const tag = compact(element.tag, 40).toLowerCase();
    const role = compact(element.role, 40).toLowerCase();
    const type = compact(element.type, 40).toLowerCase();
    const isActionControl = ["button", "input"].includes(tag) ||
      ["button", "menuitem"].includes(role) ||
      ["button", "submit", "image"].includes(type) ||
      !href;
    const explicitAction = /\b(delete|remove|discard|move to trash|mark as spam|report spam|send to spam)\b/.test(label) ||
      label.includes("удалить") ||
      label.includes("удаление") ||
      label.includes("переместить в корзину") ||
      label.includes("пометить как спам") ||
      label.includes("отправить в спам");
    const shortActionLabel = isActionControl && (
      /(^|\s)(spam|trash)(\s|$)/.test(label) ||
      /(^|\s)(в\s+спам|спам|корзина|корзину)(\s|$)/.test(label)
    );
    const destructiveEndpoint = /(?:[?&](?:action|executed_action)=(?:delete|remove|trash|tospam)|\/(?:delete|remove|trash)(?:[/?#]|$))/.test(href);
    return explicitAction || shortActionLabel || destructiveEndpoint;
  }

  function actionSuccessEvidence(state, lastAction) {
    if (lastAction?.name !== "click") return "";
    const stateUrl = String(state?.url || "").trim();
    try {
      const url = new URL(stateUrl);
      const action = String(url.searchParams.get("executed_action") || url.searchParams.get("action") || "")
        .trim()
        .toLowerCase();
      const count = Number(url.searchParams.get("count") || 0);
      if (/^(delete|remove|trash|tospam|spam)$/.test(action) && (count > 0 || !url.searchParams.has("count"))) {
        return `Confirmed action from result URL: ${stateUrl}`;
      }
    } catch (_error) {
    }
    const text = compact(`${state?.title || ""} ${state?.text || ""}`, 4000).toLowerCase();
    const successText = [
      "message deleted",
      "moved to trash",
      "marked as spam",
      "successfully deleted",
      "удалено",
      "письмо удалено",
      "перемещено в корзину",
      "помечено как спам"
    ].find((marker) => text.includes(marker));
    return successText ? `Confirmed action from visible success text: ${successText}` : "";
  }

  function classificationRequiresSelection(item) {
    const text = compact([
      item?.title,
      item?.evidence,
      item?.content,
      item?.status
    ].filter(Boolean).join(" "), 5000).toLowerCase();
    const deniesSpam = [
      "spam=false",
      "selected=false",
      "не является спамом",
      "не помечено как спам",
      "без признаков спама",
      "без признаков фишинга",
      "not spam",
      "not phishing"
    ].some((marker) => text.includes(marker));
    const explicitSpam = [
      "spam=true",
      "selected=true",
      "является спамом",
      "помечено как спам",
      "фишинговое письмо",
      "мошенническое письмо",
      "фишинг",
      "мошенническ",
      "phishing attempt",
      "phishing",
      "fraudulent message",
      "fraud"
    ].some((marker) => text.includes(marker));
    if (explicitSpam && !deniesSpam) return true;
    const transactional = [
      "receipt",
      "invoice",
      "order confirmation",
      "security alert",
      "verification code",
      "кассовый чек",
      "подтверждение заказа",
      "данные заказа",
      "подтверждение адреса",
      "код подтверждения",
      "безопасност",
      "идентификация пройдена"
    ].some((marker) => text.includes(marker));
    if (transactional) return false;
    const deniesPromotion = [
      "не реклам",
      "не является реклам",
      "не выглядит как реклам",
      "без реклам",
      "not advertising",
      "not promotional",
      "not marketing"
    ].some((marker) => text.includes(marker));
    const promotional = [
      "advertising",
      "marketing",
      "promotion",
      "promotional",
      "newsletter",
      "coupon",
      "discount offer",
      "рекламн",
      "маркетингов",
      "промо",
      "купон",
      "скидк",
      "рассылк",
      "специальной цене"
    ].some((marker) => text.includes(marker));
    return promotional && !deniesPromotion;
  }

  function advanceVerificationFromPriorAction(plan, ledger) {
    const result = { plan, advanced: false, reason: "" };
    const step = currentStep(plan);
    if (!step || compact(step.kind, 40).toLowerCase() !== "verify") return result;
    const index = currentStepIndex(plan);
    const actionStep = [...(plan?.steps || []).slice(0, index)].reverse().find((item) => (
      ["act", "finalize"].includes(compact(item.kind, 40).toLowerCase()) && item.status === "done"
    ));
    if (!actionStep) return result;
    const progress = requiredOutputProgress(ledger, actionStep);
    const noActionsRequired = (actionStep.evidence || []).some((item) => (
      compact(item, 500).toLowerCase().includes("no prior classified inputs were selected")
    ));
    if (!noActionsRequired && !(progress.total > 0 && progress.done)) return result;
    const evidence = noActionsRequired
      ? "Prior action stage confirmed that no inputs required action."
      : `All prior actions have trusted confirmations (${progress.completed}/${progress.total}).`;
    const update = applyVerifier(plan, {
      current_plan_step_id: step.id,
      step_complete: true,
      step_evidence: [evidence]
    });
    return { ...update, reason: evidence };
  }

  function matchTrustedInputByUrl(value, trustedInputs) {
    const normalized = String(value || "").trim().replace(/\/$/, "").toLowerCase();
    const exactMatch = (trustedInputs || []).find((item) => (
      String(item?.url || "").trim().replace(/\/$/, "").toLowerCase() === normalized
    ));
    if (exactMatch) return exactMatch;
    let target;
    try {
      target = new URL(String(value || ""));
    } catch (_error) {
      return null;
    }
    const targetPath = target.pathname.replace(/\/$/, "").toLowerCase();
    const routeMatches = (trustedInputs || []).filter((item) => {
      try {
        const candidate = new URL(String(item?.url || ""));
        if (candidate.origin.toLowerCase() !== target.origin.toLowerCase()) return false;
        const candidatePath = candidate.pathname.replace(/\/$/, "").toLowerCase();
        return targetPath.startsWith(`${candidatePath}/`) || candidatePath.startsWith(`${targetPath}/`);
      } catch (_error) {
        return false;
      }
    });
    return routeMatches.length === 1 ? routeMatches[0] : null;
  }

  function sameResourceIdentity(left, right) {
    const leftValue = String(left || "").trim();
    const rightValue = String(right || "").trim();
    if (!leftValue || !rightValue) return false;
    return Boolean(
      matchTrustedInputByUrl(leftValue, [{ url: rightValue }]) ||
      matchTrustedInputByUrl(rightValue, [{ url: leftValue }])
    );
  }

  function latestPriorOutputBatch(ledger, currentStep) {
    const outputs = (ledger?.completedItems || []).filter((item) => (
      item.record_type === "output" && item.step_id && item.step_id !== currentStep?.id
    ));
    const latestStepId = [...outputs].reverse().find((item) => item.step_id)?.step_id || "";
    return outputs.filter((item) => item.step_id === latestStepId);
  }

  function latestPriorOutputItems(ledger, currentStep) {
    const latestOutputs = latestPriorOutputBatch(ledger, currentStep);
    const consumesSelection = ["compose", "act", "finalize"].includes(
      compact(currentStep?.kind, 40).toLowerCase()
    );
    return consumesSelection && latestOutputs.some((item) => typeof item.selected === "boolean")
      ? latestOutputs.filter((item) => item.selected === true)
      : latestOutputs;
  }

  function trustedPageSnapshot(ledger, currentStep, state) {
    if (compact(currentStep?.kind, 40).toLowerCase() !== "enrich") return null;
    const trustedInputs = latestPriorOutputItems(ledger, currentStep);
    const input = matchTrustedInputByUrl(state?.url, trustedInputs);
    if (!input) return null;
    const alreadyRecorded = (ledger?.completedItems || []).some((item) => (
      item.step_id === currentStep.id &&
      item.record_type === "output" &&
      sameResourceIdentity(item.url, input.url)
    ));
    if (alreadyRecorded) return null;
    const content = String(state?.text || "").trim().slice(0, 5000);
    if (content.length < 120) return null;
    return {
      title: input.title || state?.title || "Trusted input",
      url: input.url,
      evidence: `Visible content extracted from trusted detail page: ${String(state?.url || "").slice(0, 1800)}`,
      content,
      status: "read",
      step_id: currentStep.id,
      record_type: "output"
    };
  }

  function remainingTrustedInputs(ledger, currentStep) {
    const inputs = latestPriorOutputItems(ledger, currentStep);
    const completedItems = (ledger?.completedItems || [])
      .filter((item) => item.step_id === currentStep?.id && item.record_type === "output")
      .filter((item) => item.url);
    return inputs.filter((input) => !completedItems.some((completed) => (
      sameResourceIdentity(input.url, completed.url)
    )));
  }

  function requiresProgressRecording(ledger, currentStep) {
    const kind = compact(currentStep?.kind, 40).toLowerCase();
    if (!["collect", "observe", "classify"].includes(kind)) return false;
    const progress = requiredOutputProgress(ledger, currentStep);
    return progress.total > 0 && progress.completed > 0 && !progress.done;
  }

  function resolveConditionalActionStep(plan, ledger) {
    const result = {
      plan,
      changed: false,
      advanced: false,
      skipped: false,
      inputCount: null,
      reason: ""
    };
    const step = currentStep(plan);
    if (!step || !["act", "finalize"].includes(compact(step.kind, 40).toLowerCase())) return result;
    const priorOutputs = latestPriorOutputBatch(ledger, step);
    if (!priorOutputs.length || !priorOutputs.every((item) => typeof item.selected === "boolean")) return result;
    const selectedCount = priorOutputs.filter((item) => item.selected === true).length;
    const next = clonePlan(plan);
    const nextStep = currentStep(next);
    result.inputCount = selectedCount;
    if (selectedCount === 0) {
      const evidence = "No prior classified inputs were selected for this action.";
      nextStep.status = "done";
      nextStep.evidence = Array.from(new Set([...(nextStep.evidence || []), evidence])).slice(-8);
      const index = currentStepIndex(next);
      const followingStep = next.steps.slice(index + 1).find((item) => item.status === "pending");
      if (followingStep) followingStep.status = "current";
      return {
        ...result,
        plan: next,
        changed: true,
        advanced: true,
        skipped: true,
        reason: evidence
      };
    }
    const itemFields = ["title", "url", "evidence", "content", "text", "selected", "status"];
    const itemRequirements = (nextStep.requiredOutputs || []).filter((requirement) => (
      (requirement.fields || []).some((field) => itemFields.includes(compact(field, 80).toLowerCase()))
    ));
    if (!itemRequirements.length) {
      nextStep.requiredOutputs = [
        ...(nextStep.requiredOutputs || []),
        { name: "action_confirmations", count: selectedCount, fields: ["title", "url", "evidence"] }
      ];
    } else {
      for (const requirement of itemRequirements) requirement.count = selectedCount;
    }
    const alreadyBound = Number(step.boundInputCount) === selectedCount &&
      (step.requiredOutputs || []).some((requirement) => Number(requirement.count) === selectedCount);
    nextStep.boundInputCount = selectedCount;
    return {
      ...result,
      plan: alreadyBound ? plan : next,
      changed: !alreadyBound,
      inputCount: selectedCount,
      reason: `Action stage bound to ${selectedCount} selected input(s).`
    };
  }

  function promptView(plan) {
    const step = currentStep(plan);
    return {
      goal: plan?.goal || "",
      success_definition: plan?.successDefinition || "",
      revision: Number(plan?.revision || 0),
      current_step: step ? {
        id: step.id,
        objective: step.objective,
        success_evidence: step.success_evidence,
        required_outputs: step.requiredOutputs || [],
        kind: step.kind,
        actions_taken: step.attempts,
        consecutive_no_progress: step.noProgress,
        recoveries: Number(step.recoveries || 0),
        recovery_notes: step.recoveryNotes || [],
        evidence: step.evidence || []
      } : null,
      completed_steps: (plan?.steps || [])
        .filter((item) => item.status === "done")
        .map((item) => ({ id: item.id, objective: item.objective, evidence: item.evidence || [] })),
      remaining_steps: (plan?.steps || [])
        .filter((item) => item.status === "pending")
        .map((item) => ({ id: item.id, objective: item.objective }))
    };
  }

  function logLines(plan) {
    const markers = { done: "[x]", current: "[>]", pending: "[ ]", skipped: "[-]" };
    return (plan?.steps || []).map((step, index) => `${markers[step.status] || "[ ]"} ${index + 1}. ${step.objective}`);
  }

  return {
    PLAN_VERSION,
    normalizePlan,
    currentStep,
    currentStepIndex,
    isComplete,
    recordAttempt,
    requiredOutputProgress,
    advanceSatisfiedOutputStep,
    enforceRequiredOutputs,
    applyVerifier,
    needsRecovery,
    canRecoverCurrentStep,
    recoverCurrentStep,
    recordDurableProgress,
    detectOscillation,
    chooseNewChildTab,
    isDestructiveElement,
    actionSuccessEvidence,
    classificationRequiresSelection,
    advanceVerificationFromPriorAction,
    matchTrustedInputByUrl,
    sameResourceIdentity,
    latestPriorOutputBatch,
    latestPriorOutputItems,
    trustedPageSnapshot,
    remainingTrustedInputs,
    requiresProgressRecording,
    resolveConditionalActionStep,
    promptView,
    logLines
  };
});
