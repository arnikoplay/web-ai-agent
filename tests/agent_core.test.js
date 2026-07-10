const assert = require("node:assert/strict");
const AgentCore = require("../extension/agent_core.js");

function testPlanLifecycle() {
  let plan = AgentCore.normalizePlan({
    goal: "Complete a browser task",
    steps: [
      { id: "inspect", objective: "Inspect", success_evidence: ["Page found"] },
      { id: "act", objective: "Act", success_evidence: ["Result visible"] }
    ]
  }, "fallback");
  assert.equal(AgentCore.currentStep(plan).id, "inspect");
  const update = AgentCore.applyVerifier(plan, {
    current_plan_step_id: "inspect",
    step_complete: true,
    step_evidence: ["Relevant page is visible"]
  });
  plan = update.plan;
  assert.equal(update.advanced, true);
  assert.equal(AgentCore.currentStep(plan).id, "act");
  plan = AgentCore.applyVerifier(plan, {
    current_plan_step_id: "act",
    step_complete: true,
    step_evidence: ["Requested result is visible"]
  }).plan;
  assert.equal(AgentCore.isComplete(plan), true);
}

function testStallAndOscillation() {
  let plan = AgentCore.normalizePlan({ steps: [{ id: "one", objective: "One" }] }, "task");
  plan = AgentCore.recordAttempt(plan, false);
  assert.equal(AgentCore.needsRecovery(plan).needed, false);
  plan = AgentCore.recordAttempt(plan, false);
  assert.equal(AgentCore.needsRecovery(plan).needed, true);
  assert.equal(AgentCore.detectOscillation(["A", "B", "A", "B"]), true);
  assert.equal(AgentCore.detectOscillation(["A", "B", "C", "D"]), false);
  assert.equal(AgentCore.detectOscillation(["A", "A", "A"]), false);
}

function testUsefulActionsDoNotTriggerPrematureRecovery() {
  let plan = AgentCore.normalizePlan({
    steps: [{ id: "inspect", objective: "Open and inspect", max_attempts: 3 }]
  }, "task");
  assert.equal(AgentCore.currentStep(plan).maxAttempts, 4);
  for (let index = 0; index < 30; index += 1) plan = AgentCore.recordAttempt(plan, true);
  assert.equal(AgentCore.needsRecovery(plan).needed, false);
}

function testNoSiteSpecificFallback() {
  const plan = AgentCore.normalizePlan({}, "Do an unfamiliar task");
  assert.equal(plan.steps.length, 3);
  assert.equal(plan.steps.some((step) => /hh\.ru|gmail|pizza|youtube/i.test(step.objective)), false);
}

function testRecoveryKeepsTheOriginalRoute() {
  let plan = AgentCore.normalizePlan({
    steps: [
      {
        id: "facts",
        objective: "Подтвердить ключевые факты из резюме пользователя",
        required_outputs: [{ name: "profile_facts", count: 3, fields: ["key", "value"] }]
      },
      { id: "confirm", objective: "Проверить ключевые факты резюме пользователя" },
      { id: "items", objective: "Выбрать три подходящих объекта" }
    ]
  }, "task");
  plan = AgentCore.applyVerifier(plan, {
    current_plan_step_id: "facts",
    step_complete: true,
    step_evidence: ["Факты сохранены"]
  }).plan;
  plan = AgentCore.recordAttempt(plan, false, "route failed");
  const originalRoute = plan.steps.map((step) => `${step.id}:${step.status}`);
  const recovered = AgentCore.recoverCurrentStep(plan, "Use another visible route for this stage");
  assert.deepEqual(recovered.steps.map((step) => `${step.id}:${step.status}`), originalRoute);
  assert.equal(AgentCore.currentStep(recovered).id, "confirm");
  assert.equal(AgentCore.currentStep(recovered).attempts, 0);
  assert.equal(AgentCore.currentStep(recovered).recoveries, 1);
  assert.equal(recovered.steps[0].requiredOutputs[0].count, 3);
  assert.equal(AgentCore.canRecoverCurrentStep(recovered, 2), true);
  const recoveredAgain = AgentCore.recoverCurrentStep(recovered, "Second route failure");
  assert.equal(AgentCore.canRecoverCurrentStep(recoveredAgain, 2), false);
}

function testOnlyChildTabsJoinTheWorkspace() {
  const previousIds = new Set([10, 11]);
  const unrelatedActiveTab = { id: 20, openerTabId: 99, active: true };
  const childTab = { id: 21, openerTabId: 10, active: false };
  assert.equal(
    AgentCore.chooseNewChildTab([unrelatedActiveTab, childTab], 10, previousIds).id,
    21
  );
  assert.equal(
    AgentCore.chooseNewChildTab([unrelatedActiveTab], 10, previousIds),
    null
  );
}

function testNestedPageUrlMatchesOneTrustedInput() {
  const inputs = [
    { title: "first", url: "https://mail.example.test/message/123" },
    { title: "second", url: "https://mail.example.test/message/456" }
  ];
  assert.equal(
    AgentCore.matchTrustedInputByUrl("https://mail.example.test/message/123/new", inputs).title,
    "first"
  );
  assert.equal(
    AgentCore.matchTrustedInputByUrl("https://other.example.test/message/123/new", inputs),
    null
  );
}

function testComposeRequiresFullTrustedArtifacts() {
  const plan = AgentCore.normalizePlan({
    steps: [{
      id: "compose_letters",
      objective: "Compose three letters",
      kind: "compose",
      required_outputs: [{ name: "letters", count: 3, fields: ["title", "url", "content"] }]
    }]
  }, "task");
  const step = AgentCore.currentStep(plan);
  const claimedComplete = {
    current_plan_step_id: step.id,
    step_complete: true,
    step_evidence: ["Three letters prepared"]
  };
  const summaryOnlyLedger = {
    facts: [],
    completedItems: [
      { step_id: step.id, record_type: "output", title: "one", evidence: "Text prepared" },
      { step_id: step.id, record_type: "observation", title: "two", content: "x".repeat(120) },
      { step_id: step.id, record_type: "verifier", title: "three", content: "x".repeat(120) }
    ]
  };
  const blocked = AgentCore.enforceRequiredOutputs(claimedComplete, summaryOnlyLedger, step);
  assert.equal(blocked.step_complete, false);

  const completeLedger = {
    facts: [],
    completedItems: [1, 2, 3].map((index) => ({
      step_id: step.id,
      record_type: "output",
      title: `letter ${index}`,
      url: `https://example.test/vacancy/${index}`,
      content: `Здравствуйте. ${"Полный персонализированный текст письма. ".repeat(3)}`
    }))
  };
  const accepted = AgentCore.enforceRequiredOutputs(claimedComplete, completeLedger, step);
  assert.equal(accepted.step_complete, true);
}

function testObservedAlternativesDoNotReplaceSelectedInputs() {
  const ledger = {
    completedItems: [
      { step_id: "profile", record_type: "output", title: "Resume", url: "https://example.test/resume" },
      { step_id: "select", record_type: "observation", title: "Observed extra", url: "https://example.test/extra" },
      { step_id: "select", record_type: "output", title: "Selected one", url: "https://example.test/one" },
      { step_id: "select", record_type: "output", title: "Selected two", url: "https://example.test/two" },
      { step_id: "select", record_type: "output", title: "Selected three", url: "https://example.test/three" }
    ]
  };
  const inputs = AgentCore.latestPriorOutputItems(ledger, { id: "compose" });
  assert.deepEqual(inputs.map((item) => item.title), ["Selected one", "Selected two", "Selected three"]);
}

function testFactsCannotReplaceRequiredSelectedItems() {
  const plan = AgentCore.normalizePlan({
    steps: [{
      id: "select",
      objective: "Select three objects",
      kind: "collect",
      required_outputs: [{ name: "selected", count: 3, fields: ["title", "url", "evidence"] }]
    }]
  }, "task");
  const step = AgentCore.currentStep(plan);
  const analysis = { step_complete: true, step_evidence: ["Selection complete"] };
  const ledger = {
    facts: [1, 2, 3].map((index) => ({ step_id: step.id, key: `fact${index}`, value: "value" })),
    completedItems: [1, 2, 3].map((index) => ({
      step_id: step.id,
      record_type: index === 1 ? "output" : "observation",
      title: `item${index}`,
      url: `https://example.test/${index}`
    }))
  };
  assert.equal(AgentCore.enforceRequiredOutputs(analysis, ledger, step).step_complete, false);
}

function testDuplicateUrlsCannotSatisfyBulkOutputCount() {
  const plan = AgentCore.normalizePlan({
    steps: [{
      id: "collect",
      objective: "Collect ten messages",
      kind: "collect",
      required_outputs: [{ name: "messages", count: 10, fields: ["title", "url", "content"] }]
    }]
  }, "task");
  const step = AgentCore.currentStep(plan);
  const ledger = {
    facts: [],
    completedItems: Array.from({ length: 10 }, (_, index) => ({
      step_id: step.id,
      record_type: "output",
      title: `Aggregate attempt ${index}`,
      url: "https://example.test/inbox",
      content: "x".repeat(120)
    }))
  };
  assert.equal(
    AgentCore.enforceRequiredOutputs({ step_complete: true }, ledger, step).step_complete,
    false
  );
}

function testRequiredOutputProgressCountsUniqueTrustedItems() {
  const plan = AgentCore.normalizePlan({
    steps: [{
      id: "read_messages",
      objective: "Read ten messages",
      kind: "collect",
      required_outputs: [{ name: "messages", count: 10, fields: ["title", "url", "content"] }]
    }]
  }, "task");
  const step = AgentCore.currentStep(plan);
  const ledger = {
    facts: [{ step_id: step.id, key: "mailbox", value: "inbox" }],
    completedItems: [
      { step_id: step.id, record_type: "output", title: "one", url: "https://example.test/message/1", content: "First complete message body." },
      { step_id: step.id, record_type: "output", title: "one duplicate", url: "https://example.test/message/1", content: "First complete message body." },
      { step_id: step.id, record_type: "output", title: "two", url: "https://example.test/message/2", content: "Second complete message body." },
      { step_id: step.id, record_type: "output", title: "three", url: "https://example.test/message/3", content: "Third complete message body." },
      { step_id: step.id, record_type: "observation", title: "not trusted", url: "https://example.test/message/4" }
    ]
  };
  const progress = AgentCore.requiredOutputProgress(ledger, step);
  assert.equal(progress.completed, 3);
  assert.equal(progress.total, 10);
  assert.equal(progress.done, false);
}

function testSatisfiedOutputContractAdvancesWithoutVerifierApproval() {
  const plan = AgentCore.normalizePlan({
    steps: [
      {
        id: "collect",
        objective: "Collect five messages",
        kind: "collect",
        required_outputs: [{ name: "messages", count: 5, fields: ["title", "url", "content"] }]
      },
      { id: "classify", objective: "Classify messages", kind: "classify" }
    ]
  }, "task");
  const step = AgentCore.currentStep(plan);
  const completeLedger = {
    facts: [],
    completedItems: Array.from({ length: 5 }, (_, index) => ({
      step_id: step.id,
      record_type: "output",
      title: `message ${index + 1}`,
      url: `https://example.test/message/${index + 1}`,
      content: `Complete message body number ${index + 1}.`
    }))
  };
  const update = AgentCore.advanceSatisfiedOutputStep(plan, completeLedger);
  assert.equal(update.advanced, true);
  assert.equal(AgentCore.currentStep(update.plan).id, "classify");

  const destructivePlan = AgentCore.normalizePlan({
    steps: [
      {
        id: "delete",
        objective: "Delete one message",
        kind: "act",
        required_outputs: [{ name: "confirmations", count: 1, fields: ["title", "url", "evidence"] }]
      },
      { id: "verify", objective: "Verify deletion", kind: "verify" }
    ]
  }, "task");
  const destructiveStep = AgentCore.currentStep(destructivePlan);
  const claimedLedger = {
    facts: [],
    completedItems: [{
      step_id: destructiveStep.id,
      record_type: "output",
      title: "message",
      url: "https://example.test/message/1",
      evidence: "claimed deleted"
    }]
  };
  assert.equal(AgentCore.advanceSatisfiedOutputStep(destructivePlan, claimedLedger).advanced, false);

  const mislabeledPlan = AgentCore.normalizePlan({
    steps: [
      {
        id: "metadata",
        objective: "Collect five message links",
        kind: "navigate",
        required_outputs: [{ name: "messages", count: 5, fields: ["title", "url", "content"] }]
      },
      { id: "read", objective: "Read the messages", kind: "enrich" }
    ]
  }, "task");
  const mislabeledStep = AgentCore.currentStep(mislabeledPlan);
  const mislabeledLedger = {
    facts: [],
    completedItems: Array.from({ length: 5 }, (_, index) => ({
      step_id: mislabeledStep.id,
      record_type: "output",
      title: `message ${index + 1}`,
      url: `https://example.test/message/${index + 1}`,
      content: `Visible message preview number ${index + 1}.`
    }))
  };
  assert.equal(AgentCore.advanceSatisfiedOutputStep(mislabeledPlan, mislabeledLedger).advanced, true);
}

function testClassificationPassesOnlySelectedOutputsForward() {
  const ledger = {
    completedItems: [
      { step_id: "classify", record_type: "output", title: "one", url: "https://example.test/1", selected: false },
      { step_id: "classify", record_type: "output", title: "two", url: "https://example.test/2", selected: true },
      { step_id: "classify", record_type: "output", title: "three", url: "https://example.test/3", selected: false }
    ]
  };
  assert.deepEqual(
    AgentCore.latestPriorOutputItems(ledger, { id: "act", kind: "act" }).map((item) => item.title),
    ["two"]
  );
  assert.deepEqual(
    AgentCore.latestPriorOutputItems(ledger, { id: "read", kind: "enrich" }).map((item) => item.title),
    ["one", "two", "three"]
  );
}

function testConditionalActionCountUsesOnlySelectedInputs() {
  const plan = AgentCore.normalizePlan({
    steps: [
      {
        id: "classify",
        objective: "Classify five messages",
        kind: "classify",
        required_outputs: [{ name: "decisions", count: 5, fields: ["title", "url", "evidence", "selected"] }]
      },
      {
        id: "delete",
        objective: "Delete selected messages",
        kind: "act",
        required_outputs: [{ name: "deletions", count: 5, fields: ["title", "url", "evidence"] }]
      },
      { id: "verify", objective: "Verify the result", kind: "verify" }
    ]
  }, "task");
  const classifiedPlan = AgentCore.applyVerifier(plan, {
    current_plan_step_id: "classify",
    step_complete: true,
    step_evidence: ["Five decisions recorded"]
  }).plan;
  const ledger = {
    completedItems: Array.from({ length: 5 }, (_, index) => ({
      step_id: "classify",
      record_type: "output",
      title: `message ${index + 1}`,
      url: `https://example.test/message/${index + 1}`,
      evidence: "classified",
      selected: index < 2
    }))
  };
  const update = AgentCore.resolveConditionalActionStep(classifiedPlan, ledger);
  assert.equal(update.changed, true);
  assert.equal(update.skipped, false);
  assert.equal(AgentCore.currentStep(update.plan).requiredOutputs[0].count, 2);
  assert.equal(AgentCore.latestPriorOutputItems(ledger, AgentCore.currentStep(update.plan)).length, 2);
}

function testConditionalActionSkipsWhenNothingWasSelected() {
  const plan = AgentCore.normalizePlan({
    steps: [
      { id: "classify", objective: "Classify", kind: "classify" },
      { id: "delete", objective: "Delete selected", kind: "act" },
      { id: "verify", objective: "Verify", kind: "verify" }
    ]
  }, "task");
  const classifiedPlan = AgentCore.applyVerifier(plan, {
    current_plan_step_id: "classify",
    step_complete: true
  }).plan;
  const ledger = {
    completedItems: [1, 2, 3].map((index) => ({
      step_id: "classify",
      record_type: "output",
      title: `message ${index}`,
      url: `https://example.test/message/${index}`,
      selected: false
    }))
  };
  const update = AgentCore.resolveConditionalActionStep(classifiedPlan, ledger);
  assert.equal(update.advanced, true);
  assert.equal(update.skipped, true);
  assert.equal(AgentCore.currentStep(update.plan).id, "verify");
}

function testDestructiveSemanticDetection() {
  assert.equal(AgentCore.isDestructiveElement({ tag: "input", value: "В спам" }), true);
  assert.equal(AgentCore.isDestructiveElement({ tag: "button", name: "Trash" }), true);
  assert.equal(AgentCore.isDestructiveElement({ tag: "a", name: "Спам", href: "https://example.test/folder/spam" }), false);
  assert.equal(AgentCore.isDestructiveElement({ tag: "a", name: "Action", href: "https://example.test/inbox?executed_action=tospam" }), true);
}

function testActionSuccessEvidenceRejectsFailedAndAcceptsSuccessfulResults() {
  const click = { name: "click", arguments: { element_id: 1 } };
  assert.match(
    AgentCore.actionSuccessEvidence({
      url: "https://example.test/inbox?executed_action=delete&count=1"
    }, click),
    /Confirmed action/
  );
  assert.equal(AgentCore.actionSuccessEvidence({
    url: "https://example.test/inbox?executed_action=messages_not_selected&count=0"
  }, click), "");
  assert.equal(AgentCore.actionSuccessEvidence({
    url: "https://example.test/inbox?executed_action=delete&count=1"
  }, { name: "go_to_url" }), "");
}

function testPromotionalClassificationMustContinueToCleanup() {
  assert.equal(AgentCore.classificationRequiresSelection({
    title: "Special offer",
    evidence: "Маркетинговое предложение со скидкой 50%, но без признаков фишинга."
  }), true);
  assert.equal(AgentCore.classificationRequiresSelection({
    title: "Order receipt",
    evidence: "Кассовый чек и подтверждение заказа со скидкой."
  }), false);
  assert.equal(AgentCore.classificationRequiresSelection({
    title: "Security warning",
    evidence: "Фишинг: мошенническая попытка получить пароль."
  }), true);
  assert.equal(AgentCore.classificationRequiresSelection({
    title: "Yandex Webmaster",
    evidence: "Служебное уведомление, не выглядит как рекламная масса; не помечено как спам."
  }), false);
}

function testVerificationAdvancesFromConfirmedActionContract() {
  const plan = AgentCore.normalizePlan({
    steps: [
      {
        id: "delete",
        objective: "Delete two selected messages",
        kind: "act",
        required_outputs: [{ name: "deletions", count: 2, fields: ["title", "url", "evidence"] }]
      },
      { id: "verify", objective: "Verify deletion", kind: "verify" }
    ]
  }, "task");
  const actionStep = AgentCore.currentStep(plan);
  const ledger = {
    completedItems: [1, 2].map((index) => ({
      step_id: actionStep.id,
      record_type: "output",
      title: `message ${index}`,
      url: `https://example.test/message/${index}`,
      evidence: "Confirmed action from result URL"
    }))
  };
  const actionDone = AgentCore.applyVerifier(plan, {
    current_plan_step_id: actionStep.id,
    step_complete: true
  }).plan;
  const update = AgentCore.advanceVerificationFromPriorAction(actionDone, ledger);
  assert.equal(update.advanced, true);
  assert.equal(AgentCore.isComplete(update.plan), true);
}

function testTrustedPageSnapshotUsesOnlyTheOriginalInputIdentity() {
  const currentStep = { id: "read", kind: "enrich" };
  const ledger = {
    completedItems: [{
      step_id: "collect",
      record_type: "output",
      title: "Original message",
      url: "https://example.test/message/10",
      selected: true
    }]
  };
  const snapshot = AgentCore.trustedPageSnapshot(ledger, currentStep, {
    url: "https://example.test/message/10/new",
    title: "Inbox",
    text: "Complete visible message body. ".repeat(10)
  });
  assert.equal(snapshot.url, "https://example.test/message/10");
  assert.equal(snapshot.title, "Original message");
  assert.equal(snapshot.record_type, "output");
  assert.equal(AgentCore.trustedPageSnapshot(ledger, currentStep, {
    url: "https://example.test/folder/spam",
    text: "Unrelated folder content. ".repeat(10)
  }), null);
  ledger.completedItems.push(snapshot);
  assert.equal(AgentCore.trustedPageSnapshot(ledger, currentStep, {
    url: "https://example.test/message/10",
    text: "Complete visible message body. ".repeat(10)
  }), null);
}

function testRemainingTrustedInputsPreservesOrderAndExcludesCompleted() {
  const currentStep = { id: "read", kind: "enrich" };
  const ledger = {
    completedItems: [
      ...[1, 2, 3].map((index) => ({
        step_id: "collect",
        record_type: "output",
        title: `message ${index}`,
        url: `https://example.test/message/${index}`,
        selected: true
      })),
      {
        step_id: "read",
        record_type: "output",
        title: "message 1",
        url: "https://example.test/message/1",
        content: "read"
      }
    ]
  };
  assert.deepEqual(
    AgentCore.remainingTrustedInputs(ledger, currentStep).map((item) => item.title),
    ["message 2", "message 3"]
  );
}

function testPartialCollectionRequiresAnotherProgressRecord() {
  const currentStep = {
    id: "collect",
    kind: "collect",
    requiredOutputs: [{ name: "messages", count: 5, fields: ["title", "url"] }]
  };
  const ledger = {
    completedItems: [1, 2, 3, 4].map((index) => ({
      step_id: "collect",
      record_type: "output",
      title: `message ${index}`,
      url: `https://example.test/message/${index}`
    }))
  };
  assert.equal(AgentCore.requiresProgressRecording(ledger, currentStep), true);
  ledger.completedItems.push({
    step_id: "collect",
    record_type: "output",
    title: "message 5",
    url: "https://example.test/message/5"
  });
  assert.equal(AgentCore.requiresProgressRecording(ledger, currentStep), false);
  assert.equal(AgentCore.requiresProgressRecording(ledger, { ...currentStep, kind: "enrich" }), false);
}

function testNestedUrlVariantsCountAsOneResource() {
  assert.equal(
    AgentCore.sameResourceIdentity(
      "https://example.test/message/42",
      "https://example.test/message/42/new"
    ),
    true
  );
  const currentStep = {
    id: "collect",
    kind: "collect",
    requiredOutputs: [{ name: "messages", count: 2, fields: ["title", "url"] }]
  };
  const ledger = {
    completedItems: [
      { step_id: "collect", record_type: "output", title: "one", url: "https://example.test/message/42" },
      { step_id: "collect", record_type: "output", title: "one duplicate", url: "https://example.test/message/42/new" }
    ]
  };
  assert.equal(AgentCore.requiredOutputProgress(ledger, currentStep).completed, 1);
}

function testDurableOutputResetsLocalRecoveryBudget() {
  let plan = AgentCore.normalizePlan({ steps: [{ id: "collect", objective: "Collect" }] }, "task");
  plan = AgentCore.recoverCurrentStep(plan, "temporary route failure");
  assert.equal(AgentCore.currentStep(plan).recoveries, 1);
  plan = AgentCore.recordDurableProgress(plan);
  assert.equal(AgentCore.currentStep(plan).recoveries, 0);
  assert.equal(AgentCore.currentStep(plan).noProgress, 0);
  assert.equal(AgentCore.canRecoverCurrentStep(plan, 2), true);
}

testPlanLifecycle();
testStallAndOscillation();
testUsefulActionsDoNotTriggerPrematureRecovery();
testNoSiteSpecificFallback();
testRecoveryKeepsTheOriginalRoute();
testOnlyChildTabsJoinTheWorkspace();
testNestedPageUrlMatchesOneTrustedInput();
testComposeRequiresFullTrustedArtifacts();
testObservedAlternativesDoNotReplaceSelectedInputs();
testFactsCannotReplaceRequiredSelectedItems();
testDuplicateUrlsCannotSatisfyBulkOutputCount();
testRequiredOutputProgressCountsUniqueTrustedItems();
testSatisfiedOutputContractAdvancesWithoutVerifierApproval();
testClassificationPassesOnlySelectedOutputsForward();
testConditionalActionCountUsesOnlySelectedInputs();
testConditionalActionSkipsWhenNothingWasSelected();
testDestructiveSemanticDetection();
testActionSuccessEvidenceRejectsFailedAndAcceptsSuccessfulResults();
testPromotionalClassificationMustContinueToCleanup();
testVerificationAdvancesFromConfirmedActionContract();
testTrustedPageSnapshotUsesOnlyTheOriginalInputIdentity();
testRemainingTrustedInputsPreservesOrderAndExcludesCompleted();
testPartialCollectionRequiresAnotherProgressRecord();
testNestedUrlVariantsCountAsOneResource();
testDurableOutputResetsLocalRecoveryBudget();
console.log("agent_core tests passed");
