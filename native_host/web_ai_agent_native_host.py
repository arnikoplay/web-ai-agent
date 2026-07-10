from __future__ import annotations

import base64
import contextlib
import json
import math
import os
import queue
import shutil
import struct
import sys
import tempfile
import threading
import time
import urllib.request
import wave
import zipfile
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from openai import OpenAI


ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

HOST_NAME = "com.web_ai_agent.host"
load_dotenv(ROOT / ".env")

DEFAULT_AGENT_MODEL = "gpt-5.4-nano"
MAX_HISTORY = 8
MAX_FORMATTED_ELEMENTS = 80
MAX_VERIFIER_ELEMENTS = 28
PAGE_TEXT_LIMIT = 4500
VERIFIER_PAGE_TEXT_LIMIT = 3200
LEDGER_TEXT_LIMIT = 8000
VERIFIER_LEDGER_TEXT_LIMIT = 4500
ELEMENT_CONTEXT_LIMIT = 280
VOSK_MODEL_NAME = os.getenv("VOSK_MODEL_NAME", "vosk-model-small-ru-0.22")
VOSK_MODEL_URL = os.getenv("VOSK_MODEL_URL", f"https://alphacephei.com/vosk/models/{VOSK_MODEL_NAME}.zip")
VOSK_MODEL: Any = None
FASTER_WHISPER_MODEL: Any = None
FASTER_WHISPER_MODEL_LOCK = threading.Lock()
FASTER_WHISPER_WARMUP_STARTED = False
VOICE_RECORDINGS: dict[str, dict[str, Any]] = {}
VOICE_RECORDINGS_LOCK = threading.Lock()
VOICE_SILENCE_SECONDS = float(os.getenv("VOICE_SILENCE_SECONDS", "1.0"))
VOICE_START_TIMEOUT_SECONDS = float(os.getenv("VOICE_START_TIMEOUT_SECONDS", "12.0"))
VOICE_MAX_SECONDS = float(os.getenv("VOICE_MAX_SECONDS", "30.0"))
VOICE_RMS_THRESHOLD = int(os.getenv("VOICE_RMS_THRESHOLD", "50"))
VOICE_MIN_TRANSCRIBE_RMS = int(os.getenv("VOICE_MIN_TRANSCRIBE_RMS", "18"))
VOICE_NOISE_MULTIPLIER = float(os.getenv("VOICE_NOISE_MULTIPLIER", "1.8"))
VOICE_MIN_FRAMES = int(os.getenv("VOICE_MIN_FRAMES", "3"))
VOICE_TRANSCRIBER = os.getenv("VOICE_TRANSCRIBER", "faster-whisper").strip().lower()
VOICE_API_MODEL = os.getenv("VOICE_API_MODEL", "whisper-large-v3-turbo").strip()
VOICE_API_LANGUAGE = os.getenv("VOICE_API_LANGUAGE", "ru").strip()
AGENT_AUTONOMY_MODE = os.getenv("AGENT_AUTONOMY_MODE", "direct").strip().lower()
AGENT_CONFIRMATION_POLICY = os.getenv("AGENT_CONFIRMATION_POLICY", "critical_only").strip().lower()
FASTER_WHISPER_MODEL_SIZE = os.getenv("FASTER_WHISPER_MODEL_SIZE", "tiny")
FASTER_WHISPER_DEVICE = os.getenv("FASTER_WHISPER_DEVICE", "cpu")
FASTER_WHISPER_COMPUTE_TYPE = os.getenv("FASTER_WHISPER_COMPUTE_TYPE", "int8")
FASTER_WHISPER_LANGUAGE = os.getenv("FASTER_WHISPER_LANGUAGE", "ru")
FASTER_WHISPER_BEAM_SIZE = int(os.getenv("FASTER_WHISPER_BEAM_SIZE", "1"))
FASTER_WHISPER_MIN_LOGPROB = float(os.getenv("FASTER_WHISPER_MIN_LOGPROB", "-0.85"))
FASTER_WHISPER_MAX_NO_SPEECH = float(os.getenv("FASTER_WHISPER_MAX_NO_SPEECH", "0.7"))


TOOLS_SCHEMA: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": "click",
            "description": "Click a visible page element by its numeric id.",
            "parameters": {
                "type": "object",
                "properties": {"element_id": {"type": "integer"}},
                "required": ["element_id"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "type_text",
            "description": "Type text into a visible input-like element by id.",
            "parameters": {
                "type": "object",
                "properties": {
                    "element_id": {"type": "integer"},
                    "text": {"type": "string"},
                    "clear_first": {"type": "boolean"},
                },
                "required": ["element_id", "text", "clear_first"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "press_key",
            "description": "Press a keyboard key such as Enter or Escape.",
            "parameters": {
                "type": "object",
                "properties": {"key": {"type": "string"}},
                "required": ["key"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "scroll",
            "description": "Scroll the current page.",
            "parameters": {
                "type": "object",
                "properties": {"direction": {"type": "string", "enum": ["up", "down"]}},
                "required": ["direction"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "go_to_url",
            "description": "Navigate the active tab to a URL.",
            "parameters": {
                "type": "object",
                "properties": {"url": {"type": "string"}},
                "required": ["url"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "switch_tab",
            "description": "Switch to an existing tab from the agent workspace tab list without navigating it away.",
            "parameters": {
                "type": "object",
                "properties": {"tab_id": {"type": "integer"}},
                "required": ["tab_id"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "record_progress",
            "description": "Store evidence-backed facts or selected items in task memory without changing the webpage.",
            "parameters": {
                "type": "object",
                "properties": {
                    "summary": {"type": "string"},
                    "facts": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "key": {"type": "string"},
                                "value": {"type": "string"},
                                "source_url": {"type": "string"},
                            },
                            "required": ["key", "value", "source_url"],
                            "additionalProperties": False,
                        },
                    },
                    "items": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "title": {"type": "string"},
                                "url": {"type": "string"},
                                "evidence": {"type": "string"},
                                "content": {
                                    "type": "string",
                                    "description": "Complete final artifact text. Required for compose-stage outputs; summaries are not accepted.",
                                },
                                "selected": {
                                    "type": "boolean",
                                    "description": "For classification stages: true only when this object should continue to the next action stage.",
                                },
                                "status": {"type": "string"},
                            },
                            "required": ["title", "url", "evidence"],
                            "additionalProperties": False,
                        },
                    },
                },
                "required": ["summary", "facts", "items"],
                "additionalProperties": False,
            },
        },
    },
    {
        "type": "function",
        "function": {
            "name": "finish_task",
            "description": "Finish the task with a short summary.",
            "parameters": {
                "type": "object",
                "properties": {"summary": {"type": "string"}},
                "required": ["summary"],
                "additionalProperties": False,
            },
        },
    },
]


SYSTEM_PROMPT = """
You are an autonomous web AI agent controlling the user's visible browser tab.
You receive a persistent execution plan, exactly one current plan step, the current page state, a task ledger, previous actions, and available tool calls.

Core rules:
1. Choose exactly one useful next tool call per step.
2. Use only numeric element ids from the current element list. Never invent CSS selectors, XPath, data attributes, or hidden routes.
3. Do not follow hardcoded site-specific scenarios. Infer the next action from the user's task, the visible page, semantic element context, and the task ledger.
4. The initial plan and its stage order are fixed for the whole task. Work only on the current plan step. Do not jump to later steps, restart completed steps, replace stages, or abandon the plan.
5. Treat each step's success_evidence as a contract. A click itself is not evidence; require a visible result, changed state, stored fact, filled value, or explicit success message.
6. If the current step requires information from the page, gather and verify it before composing text or submitting anything.
7. Never type placeholders or draft markers such as [Name], [Имя], {name}, <company>, уточню, укажите, добавлю. If a fact is missing, write a neutral final text without that fact.
8. Do not invent user facts, links, experience, language level, repositories, numbers, orders, prices, or message contents. Use only facts visible on the page or already present in the ledger.
9. If an action repeats, is blocked, or does not change the page, choose a genuinely different route that still serves the current plan step. Never refresh the same healthy page as exploration.
10. Ask the user only for login/password/code/captcha/payment/final irreversible confirmation or data that cannot be found on the visible page.
11. Call finish_task only after the verifier says the whole task is complete and every required plan step is done.
12. Use record_progress to store facts, chosen items, URLs, or evidence. source_url/item url must come from the current page, visible links, history, or ledger. Never use finish_task as a notebook and never type internal notes into an arbitrary webpage field.
13. For go_to_url, use a URL supplied by the user, visible in the current element list, or already recorded in history/ledger. Do not invent or transform private paths.
14. If the needed page is already present in AGENT WORKSPACE TABS, use switch_tab with its listed tab_id instead of navigating away from the current tab or reconstructing the URL.
15. On a compose step, record every complete final text in record_progress.items[].content. A plan, description, outline, or phrase such as "text prepared" is not a composed artifact. Use only the exact objects selected by the preceding stage.
16. After each visibly successful repeated action, use record_progress to store one confirmation output for that exact input object. Do not count a click, an opened form, or a page observation as a submitted/sent/ordered result.
17. When required_outputs requests count N, record N separate items with distinct direct URLs in record_progress.items. Never pack an array/list of N objects into one item's content and never use the listing page URL as every object's URL.
18. On a classify step, record one output for every input object and set selected=true or selected=false with evidence. The next stage receives only selected=true objects.
19. On enrich/classify/compose/action steps backed by prior objects, navigate only to exact URLs from REMAINING TRUSTED INPUT OBJECTS and preserve each input URL as the output identity. Never use next/previous controls, folder links, recommendations, adjacent items, or objects from another folder/category as substitutes.
21. When a trusted input detail page is open during an enrich step, record its complete visible content before navigating. Use scroll for reading; never use arrow keys, search fields, or next/previous controls to move between inputs.
22. For a user-requested spam cleanup, classify unsolicited advertising, promotional offers, discounts, coupons, and mass newsletters as selected=true even when they are not phishing. Keep transactional receipts, order confirmations, account verification, security alerts, and requested service notifications selected=false unless they show phishing or fraud indicators.
20. Never click delete/remove/trash/spam or another destructive control during observe, navigate, collect, enrich, classify, compose, or verify stages. Destructive actions belong only to an explicit act/finalize stage requested by the user.
"""


def autonomy_policy_prompt() -> str:
    if AGENT_AUTONOMY_MODE not in {"direct", "autonomous", "strict"}:
        return ""

    policy = [
        "Режим автономности: DIRECT.",
        "Если пользователь сформулировал задачу как действие, считай это разрешением выполнить все обычные шаги для этой задачи.",
        "Не превращай явно указанную задачу в вопрос к пользователю.",
        "Не спрашивай подтверждение для обычных переходов, поиска, чтения страниц, заполнения форм, подготовки текста и выполнения действий, которые прямо входят в задачу.",
        "Если задача требует текста, составь финальный текст по видимым фактам и введи его в подходящее editable/textbox поле.",
        "Перед вводом текста проверь, что в нём нет плейсхолдеров в квадратных/фигурных/угловых скобках и черновых слов вроде уточню/добавлю/укажите.",
        "Не выдумывай факты. Используй только найденное на странице, в истории или в task ledger.",
        "Если сайт предлагает несколько вариантов, выбери наиболее релевантный видимому контексту; спрашивай только если без выбора нельзя продолжить.",
        "Если нужно заполнить необязательное поле для продолжения задачи, заполни его разумным кратким текстом на основе доступного контекста.",
    ]
    if AGENT_CONFIRMATION_POLICY == "critical_only":
        policy.append(
            "Подтверждение нужно только для оплаты, финального оформления заказа с оплатой, ввода пароля/кода, captcha, удаления важного аккаунта/данных или действия, которое пользователь прямо не просил и которое сложно отменить."
        )
    return "\n".join(policy)


def read_message() -> dict[str, Any] | None:
    raw_length = sys.stdin.buffer.read(4)
    if not raw_length:
        return None
    message_length = struct.unpack("<I", raw_length)[0]
    if message_length <= 0:
        return None
    raw_message = sys.stdin.buffer.read(message_length)
    if not raw_message:
        return None
    return json.loads(raw_message.decode("utf-8"))


def send_message(payload: dict[str, Any]) -> None:
    encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(encoded)))
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


def error_response(message: dict[str, Any], error: Exception | str) -> dict[str, Any]:
    return {"id": message.get("id"), "ok": False, "error": str(error)}


def agent_model() -> str:
    return os.getenv("AGENT_MODEL", DEFAULT_AGENT_MODEL).strip() or DEFAULT_AGENT_MODEL


def planner_model() -> str:
    return os.getenv("AGENT_PLANNER_MODEL", os.getenv("AGENT_MODEL", DEFAULT_AGENT_MODEL)).strip() or DEFAULT_AGENT_MODEL


def verifier_model() -> str:
    return os.getenv("AGENT_VERIFIER_MODEL", os.getenv("AGENT_MODEL", DEFAULT_AGENT_MODEL)).strip() or DEFAULT_AGENT_MODEL


def agent_api_key() -> str:
    return (os.getenv("AGENT_API_KEY") or os.getenv("OPENAI_API_KEY") or "").strip()


def agent_base_url() -> str:
    return (os.getenv("AGENT_BASE_URL") or os.getenv("OPENAI_BASE_URL") or "https://api.openai.com/v1").strip()


def voice_api_key() -> str:
    return (os.getenv("VOICE_API_KEY") or os.getenv("OPENAI_API_KEY") or os.getenv("AGENT_API_KEY") or "").strip()


def voice_api_base_url() -> str:
    return (os.getenv("VOICE_API_BASE_URL") or os.getenv("OPENAI_BASE_URL") or os.getenv("AGENT_BASE_URL") or "https://api.openai.com/v1").strip()


def format_elements(elements: list[dict[str, Any]], limit: int = MAX_FORMATTED_ELEMENTS) -> str:
    if not elements:
        return "Нет доступных интерактивных элементов."
    lines = []
    for item in elements[:limit]:
        context = item.get("context") or {}
        context_parts = []
        if context.get("heading"):
            context_parts.append(f"heading={context.get('heading')}")
        if context.get("containerTag") or context.get("containerRole"):
            context_parts.append(f"container={context.get('containerTag', '')}/{context.get('containerRole', '')}")
        if context.get("containerText"):
            context_parts.append(f"container_text={context.get('containerText')}")
        elif context.get("parentText"):
            context_parts.append(f"parent_text={context.get('parentText')}")
        context_text = " ; ".join(context_parts)
        lines.append(
            f"{item.get('id')} | {item.get('tag', '')} | {item.get('role', '')} | "
            f"{item.get('name', '')} | {item.get('value', '')} | {item.get('href', '')} | "
            f"editable={bool(item.get('editable'))} | context={context_text[:ELEMENT_CONTEXT_LIMIT]}"
        )
    return "\n".join(lines)


def format_verifier_elements(elements: list[dict[str, Any]]) -> str:
    relevant_roles = {"alert", "status", "dialog", "textbox", "searchbox"}
    relevant = [
        item
        for item in elements
        if item.get("editable")
        or str(item.get("role", "")).lower() in relevant_roles
        or str(item.get("type", "")).lower() in {"submit", "file"}
    ]
    if len(relevant) < 8:
        seen_ids = {item.get("id") for item in relevant}
        relevant.extend(item for item in elements if item.get("id") not in seen_ids)
    return format_elements(relevant, MAX_VERIFIER_ELEMENTS)


def format_tabs(tabs: list[dict[str, Any]]) -> str:
    if not tabs:
        return "No additional agent workspace tabs are open."
    lines = []
    for tab in tabs[:20]:
        marker = "CURRENT" if tab.get("current") else "OPEN"
        lines.append(
            f"{tab.get('id')} | {marker} | {tab.get('title', '')} | {tab.get('url', '')}"
        )
    return "\n".join(lines)


def usage_dict(usage: Any, prompt_chars: int = 0, model: str = "") -> dict[str, Any]:
    if not usage:
        return {
            "prompt_tokens": 0,
            "completion_tokens": 0,
            "total_tokens": 0,
            "prompt_chars": prompt_chars,
            "cached_tokens": 0,
            "cost_rub": 0.0,
            "model": model,
        }
    raw = usage.model_dump() if hasattr(usage, "model_dump") else {}
    details = raw.get("prompt_tokens_details") or getattr(usage, "prompt_tokens_details", None) or {}
    if hasattr(details, "model_dump"):
        details = details.model_dump()
    cached_tokens = details.get("cached_tokens", 0) if isinstance(details, dict) else 0
    return {
        "prompt_tokens": int(getattr(usage, "prompt_tokens", 0) or 0),
        "completion_tokens": int(getattr(usage, "completion_tokens", 0) or 0),
        "total_tokens": int(getattr(usage, "total_tokens", 0) or 0),
        "prompt_chars": int(prompt_chars),
        "cached_tokens": int(cached_tokens or 0),
        "cost_rub": float(raw.get("cost_rub", getattr(usage, "cost_rub", 0)) or 0),
        "model": model,
    }


def parse_json_object(text: str) -> dict[str, Any]:
    raw = (text or "").strip()
    if raw.startswith("```"):
        raw = raw.strip("`")
        if raw.lower().startswith("json"):
            raw = raw[4:].strip()
    start = raw.find("{")
    end = raw.rfind("}")
    if start >= 0 and end > start:
        raw = raw[start : end + 1]
    try:
        value = json.loads(raw)
    except json.JSONDecodeError:
        return {}
    return value if isinstance(value, dict) else {}


def create_task_plan(message: dict[str, Any]) -> dict[str, Any]:
    api_key = agent_api_key()
    if not api_key:
        raise RuntimeError("AGENT_API_KEY пустой. Заполни .env.")

    task = str(message.get("task", "")).strip()
    state = message.get("state", {}) or {}
    ledger = message.get("ledger", {}) or {}
    history = message.get("history", []) or []
    revision = int(message.get("revision", 0) or 0)

    prompt = f"""
Create a compact execution plan for an autonomous browser agent. Return JSON only.

User task:
{task}

Starting/current page:
URL: {state.get('url', '')}
Title: {state.get('title', '')}
Visible text: {(state.get('text', '') or 'No visible text.')[:2000]}

Agent workspace tabs:
{format_tabs(state.get('tabs', []) or [])}

Existing evidence ledger:
{json.dumps(ledger, ensure_ascii=False, indent=2)[:1500]}

Recent actions:
{chr(10).join(str(item) for item in history[-4:])}

Return this schema:
{{
  "goal": "concise restatement of the requested outcome",
  "success_definition": "observable evidence that proves the whole task is complete",
  "revision": {revision},
  "assumptions": [],
  "steps": [
    {{
      "id": "short_stable_id",
      "objective": "one outcome for this stage, not a low-level click instruction",
      "success_evidence": ["observable evidence required before advancing"],
      "required_outputs": [
        {{"name": "facts_or_items_needed_by_later_steps", "count": 1, "fields": ["field names"]}}
      ],
      "kind": "observe|navigate|collect|enrich|classify|compose|act|verify|finalize"
    }}
  ]
}}

Planning rules:
- Produce 3 to 8 ordered stages. Each stage must have one objective and testable evidence.
- Each stage should normally be completable in 1 to 4 browser actions. Split broad stages that combine navigation, reading, comparison, composition, and submission.
- Define required_outputs for facts, selected objects, messages, or confirmations needed by later stages. Use an empty list when a stage produces no reusable output.
- Every compose stage must require one output per requested artifact with fields ["title", "url", "content"]. The content field means the complete final text, not a summary or outline.
- Every stage that performs a known exact N submissions, sends, applications, orders, deletions, or similar repeated actions must require N confirmation outputs with fields ["title", "url", "evidence"].
- When an action applies only to objects selected by a preceding classify stage, do not assume that all inspected objects will be selected. The runtime binds the action count to selected=true outputs and skips the action stage when that count is zero.
- Use the shortest evidence-backed route to the exact requested outcome.
- Do not inflate quantities. If the user asks for N results or actions, do not require an arbitrary larger batch before completing N.
- If the task explicitly asks to inspect N objects, required_outputs.count must be N; never represent those N objects as one aggregate output.
- Use a classify stage when the next action applies only to a subset of previously collected objects. Require one output per input with fields ["title", "url", "evidence", "selected"].
- Use an enrich stage when details/content must be opened and extracted for objects selected or collected by the preceding stage. Require one output per trusted input and preserve each input URL as its identity.
- Collect only facts required for later stages. Do not add contacts, personal data, reports, comparisons, or artifacts that the user did not request.
- Do not add a separate report stage unless reporting results is necessary to prove completion.
- Derive the plan only from the user's task and supplied state. Do not use site-specific templates.
- Never include CSS/XPath selectors, numeric element ids, or guessed hidden routes.
- Do not include exact URLs unless the user supplied one or it is a well-known public site root required by the task.
- Put information gathering before composition, composition before submission, and final verification after actions when the task requires that order.
- This is the only planning call for the task. The returned stages and order remain fixed; make every required dependency explicit now.
- A page refresh is not a plan stage. Navigation is a means, not completion evidence.
- Keep the plan short enough for a small executor model to follow precisely.
"""
    client = OpenAI(api_key=api_key, base_url=agent_base_url())
    response = client.chat.completions.create(
        model=planner_model(),
        messages=[
            {
                "role": "system",
                "content": "You are a browser-task planner. Return one valid JSON object and no prose.",
            },
            {"role": "user", "content": prompt},
        ],
    )
    content = response.choices[0].message.content or "{}"
    plan = parse_json_object(content)
    if not plan:
        plan = {
            "goal": task,
            "success_definition": "Visible evidence proves every requested outcome.",
            "revision": revision,
            "steps": [],
        }
    return {
        "id": message.get("id"),
        "ok": True,
        "plan": plan,
        "usage": usage_dict(
            response.usage,
            len(prompt) + len("You are a browser-task planner. Return one valid JSON object and no prose."),
            planner_model(),
        ),
    }


def analyze_progress(message: dict[str, Any]) -> dict[str, Any]:
    api_key = agent_api_key()
    if not api_key:
        raise RuntimeError("AGENT_API_KEY пустой. Заполни .env.")

    task = str(message.get("task", "")).strip()
    state = message.get("state", {}) or {}
    ledger = message.get("ledger", {}) or {}
    history = message.get("history", []) or []
    last_action = message.get("last_action", {}) or {}
    last_result = str(message.get("last_result", "") or "")
    execution_plan = message.get("execution_plan", {}) or {}
    current_plan_step = message.get("current_plan_step", {}) or {}
    trusted_inputs = message.get("trusted_inputs", []) or []

    prompt = f"""
You are the verifier and task-ledger updater for an autonomous browser agent.
Return JSON only. Do not choose browser actions.

User task:
{task}

Current page:
URL: {state.get('url', '')}
Title: {state.get('title', '')}

Visible text:
{(state.get('text', '') or 'No visible text.')[:VERIFIER_PAGE_TEXT_LIMIT]}

Interactive elements:
{format_verifier_elements(state.get('elements', []) or [])}

Agent workspace tabs:
{format_tabs(state.get('tabs', []) or [])}

Previous ledger:
{json.dumps(ledger, ensure_ascii=False, indent=2)[:VERIFIER_LEDGER_TEXT_LIMIT]}

Recent history:
{chr(10).join(str(item) for item in history[-8:])}

Last action:
{json.dumps(last_action, ensure_ascii=False)}

Last result:
{last_result}

Persistent execution plan:
{json.dumps(execution_plan, ensure_ascii=False, indent=2)[:3000]}

Current plan step:
{json.dumps(current_plan_step, ensure_ascii=False, indent=2)[:1500]}

Trusted input objects from the immediately preceding stage:
{json.dumps(trusted_inputs, ensure_ascii=False, indent=2)[:3000]}

Update this schema:
{{
  "phase": "observe|collect_facts|compose|act|verify|complete|blocked",
  "task_complete": false,
  "facts": [
    {{"key": "short.stable.key", "value": "fact found on page", "source": "visible page/history evidence", "step_id": "current step id"}}
  ],
  "current_item": {{"title": "", "url": "", "status": ""}},
  "completed_items": [
    {{"title": "", "url": "", "evidence": "", "content": "complete final text when this is a composed artifact", "step_id": "current step id", "record_type": "output|observation|verifier"}}
  ],
  "page_observation": {{
    "relevant": false,
    "record_as_output": false,
    "input_url": "exact URL copied from the trusted input object when enriching a prior object",
    "title": "exact current page title",
    "url": "exact current page URL",
    "evidence": "what this page contributes to the current step",
    "content": "complete extracted text/preview required by the current output contract",
    "fields": ["visible field/value summaries"]
  }},
  "action_confirmations": [
    {{
      "confirmed": false,
      "input_url": "exact URL copied from one trusted input object",
      "evidence_url": "exact current page URL",
      "title": "confirmed input title",
      "evidence": "visible proof that the requested action completed for this input"
    }}
  ],
  "warnings": [],
  "constraints": [],
  "next_goal": "",
  "current_plan_step_id": "",
  "step_complete": false,
  "step_evidence": [],
  "step_route_failed": false,
  "failure_reason": ""
}}

Verifier rules:
- Record concrete facts only when they are supported by visible page, history, or existing ledger evidence.
- If the current step requires reading details, a generic listing page is not enough evidence.
- If the current step kind is compose, require the complete non-placeholder text in trusted ledger items with record_type=output and a non-empty content field. Evidence saying that text was prepared is not sufficient.
- If the current step fills or submits composed text, require the exact final value to be visibly present in an editable field before completing that action stage.
- If current_plan_step.required_outputs requests N objects, do not mark step_complete until N distinct objects with all requested fields are stored in facts/completed_items or supplied by record_progress.
- Count required outputs only from facts or completed_items with matching step_id and record_type=output. Page observations and verifier-generated summaries are not required outputs.
- When an item requirement includes a url field, count distinct direct URLs. Several aggregate records pointing to the same listing/inbox page still count as one output.
- For selection/list stages, completed_items must contain stable titles and URLs. Merely seeing N links on a page is not enough.
- On every detailed page relevant to the current step, return page_observation with relevant=true, the exact current URL/title, concise visible evidence, and extracted fields. Do this even when the whole step is not complete yet.
- On collect/observe/enrich stages, set page_observation.record_as_output=true only when the current page itself is one complete requested object, has a direct URL, and contains every field required by current_plan_step.required_outputs. Put the extracted body/preview in content. This lets the runtime store the object without a separate record_progress call.
- On an enrich stage, copy input_url exactly from the trusted input object represented by the current detail page. Never substitute an unselected object.
- Never set record_as_output=true for an inbox/list/search/category/navigation page, even if it contains links to many requested objects.
- Set page_observation.relevant=false for recommendations, advertisements, unrelated objects, employer pages, generic navigation pages, and error pages.
- Do not return an earlier page URL as the current page observation.
- Mark task_complete=true only when visible page/history strongly indicates the requested final outcome happened.
- Never infer success from a click alone when the page still shows a form or no success evidence.
- For act/finalize stages, add one action_confirmation per trusted input only when the current page, a visible success state, or durable history proves that input was completed. Copy input_url exactly from trusted inputs and evidence_url exactly from the current page.
- A returned vacancy/product/message page may confirm success only when it visibly shows a completed/applied/sent/deleted status. Navigation back by itself is not confirmation.
- If one aggregate action visibly completes several trusted inputs, return one confirmation entry for each completed input.
- Evaluate only the supplied current plan step. Mark step_complete=true only when its success_evidence contract is satisfied by visible state, history, or ledger evidence.
- Set current_plan_step_id to the supplied current step id. Never advance to a later step yourself.
- Set step_route_failed=true only when the current route is impossible, stale, contradicted by the page, or repeatedly failed. This recovers only the same current stage; the initial plan and stage order never change.
- Never report route failure immediately after a successful navigation or a single unfamiliar page; let the executor inspect it first.
- Keep the JSON compact.
"""

    client = OpenAI(api_key=api_key, base_url=agent_base_url())
    response = client.chat.completions.create(
        model=verifier_model(),
        messages=[
            {"role": "system", "content": "You update browser-agent task ledgers. Return valid JSON only."},
            {"role": "user", "content": prompt},
        ],
    )
    content = response.choices[0].message.content or "{}"
    analysis = parse_json_object(content)
    if not analysis:
        analysis = {
            "phase": "observe",
            "task_complete": False,
            "facts": [],
            "completed_items": [],
            "warnings": ["Verifier returned invalid JSON."],
            "constraints": [],
            "next_goal": "",
        }
    return {
        "id": message.get("id"),
        "ok": True,
        "analysis": analysis,
        "usage": usage_dict(
            response.usage,
            len(prompt) + len("You update browser-agent task ledgers. Return valid JSON only."),
            verifier_model(),
        ),
    }


def execute_plan_step(message: dict[str, Any]) -> dict[str, Any]:
    api_key = agent_api_key()
    if not api_key:
        raise RuntimeError("AGENT_API_KEY пустой. Заполни .env.")

    task = str(message.get("task", "")).strip()
    state = message.get("state", {}) or {}
    history = message.get("history", []) or []
    ledger = message.get("ledger", {}) or {}
    execution_plan = message.get("execution_plan", {}) or {}
    current_plan_step = message.get("current_plan_step", {}) or {}
    feedback = str(message.get("feedback", "") or "").strip()
    required_tool = str(message.get("required_tool", "") or "").strip()
    history_text = "\n".join(str(item) for item in history[-MAX_HISTORY:]) or "Истории действий пока нет."
    ledger_text = json.dumps(ledger, ensure_ascii=False, indent=2)[:LEDGER_TEXT_LIMIT]

    user_prompt = f"""Задача пользователя:
{task}

Текущая вкладка:
URL: {state.get('url', '')}
Title: {state.get('title', '')}

Видимый текст:
{(state.get('text', '') or 'Нет видимого текста.')[:PAGE_TEXT_LIMIT]}

Интерактивные элементы в формате ID | TAG | ROLE | NAME | VALUE | HREF | editable:
{format_elements(state.get('elements', []) or [])}

AGENT WORKSPACE TABS в формате TAB_ID | STATUS | TITLE | URL:
{format_tabs(state.get('tabs', []) or [])}

Предыдущие действия:
{history_text}

Task ledger / verifier state:
{ledger_text}

Persistent execution plan:
{json.dumps(execution_plan, ensure_ascii=False, indent=2)[:3000]}

CURRENT PLAN STEP (execute only this step):
{json.dumps(current_plan_step, ensure_ascii=False, indent=2)[:1800]}

Choose one action that directly advances the current step's objective and success evidence. Do not work on later steps.
"""

    client = OpenAI(api_key=api_key, base_url=agent_base_url())
    system_messages = [{"role": "system", "content": SYSTEM_PROMPT}]
    policy_prompt = autonomy_policy_prompt()
    if policy_prompt:
        system_messages.append({"role": "system", "content": policy_prompt})
    if feedback:
        system_messages.append(
            {
                "role": "system",
                "content": (
                    "CRITICAL CORRECTION FOR THE NEXT STEP:\n"
                    f"{feedback}\n"
                    "Your next tool call must fix this issue. Do not repeat the blocked action. "
                    "For page actions use only current visible element ids. For switch_tab use only a tab_id from AGENT WORKSPACE TABS."
                ),
            }
        )
    tool_choice: Any = "auto"
    if required_tool == "record_progress":
        tool_choice = {"type": "function", "function": {"name": "record_progress"}}
    response = client.chat.completions.create(
        model=agent_model(),
        messages=[
            *system_messages,
            {"role": "user", "content": user_prompt},
        ],
        tools=TOOLS_SCHEMA,
        tool_choice=tool_choice,
    )
    choice = response.choices[0].message
    tool = None
    if choice.tool_calls:
        call = choice.tool_calls[0]
        try:
            arguments = json.loads(call.function.arguments or "{}")
        except json.JSONDecodeError:
            arguments = {}
        tool = {"name": call.function.name, "arguments": arguments}
    return {
        "id": message.get("id"),
        "ok": True,
        "message": choice.content or "",
        "tool": tool,
        "usage": usage_dict(
            response.usage,
            len(user_prompt)
            + sum(len(str(item.get("content", ""))) for item in system_messages)
            + len(json.dumps(TOOLS_SCHEMA, ensure_ascii=False)),
            agent_model(),
        ),
    }


def voice_model_path() -> Path:
    env_path = os.getenv("VOSK_MODEL_PATH", "").strip()
    if env_path:
        return Path(env_path).expanduser().resolve()
    local_app_data = os.getenv("LOCALAPPDATA")
    if local_app_data:
        return Path(local_app_data) / "WebAIAgent" / "voice_models" / VOSK_MODEL_NAME
    return Path.home() / ".web_ai_agent" / "voice_models" / VOSK_MODEL_NAME


def safe_extract_zip(archive: zipfile.ZipFile, destination: Path) -> None:
    destination = destination.resolve()
    for member in archive.infolist():
        target = (destination / member.filename).resolve()
        if destination != target and destination not in target.parents:
            raise RuntimeError(f"Unsafe zip entry outside target directory: {member.filename}")
    archive.extractall(destination)


def ensure_voice_model() -> Path:
    model_path = voice_model_path()
    if model_path.exists():
        return model_path
    if os.getenv("VOSK_MODEL_PATH", "").strip():
        raise RuntimeError(f"VOSK_MODEL_PATH указывает на несуществующую модель: {model_path}")
    model_path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(delete=False, suffix=".zip", dir=str(model_path.parent)) as tmp:
        tmp_zip = Path(tmp.name)
    try:
        with urllib.request.urlopen(VOSK_MODEL_URL, timeout=60) as response, tmp_zip.open("wb") as out:
            shutil.copyfileobj(response, out)
        with zipfile.ZipFile(tmp_zip) as archive:
            safe_extract_zip(archive, model_path.parent)
    finally:
        with contextlib.suppress(Exception):
            tmp_zip.unlink(missing_ok=True)
    if not model_path.exists():
        raise RuntimeError(f"Модель Vosk не найдена после распаковки: {model_path}")
    return model_path


def load_voice_model() -> Any:
    global VOSK_MODEL
    if VOSK_MODEL is not None:
        return VOSK_MODEL
    from vosk import Model, SetLogLevel

    SetLogLevel(-1)
    VOSK_MODEL = Model(str(ensure_voice_model()))
    return VOSK_MODEL


def recognize_audio(message: dict[str, Any]) -> dict[str, Any]:
    from vosk import KaldiRecognizer

    audio = message.get("audio", {}) or {}
    sample_rate = int(audio.get("sample_rate", 16000) or 16000)
    pcm = base64.b64decode(str(audio.get("pcm16_base64", "")))
    recognizer = KaldiRecognizer(load_voice_model(), sample_rate)
    for offset in range(0, len(pcm), 8000):
        recognizer.AcceptWaveform(pcm[offset : offset + 8000])
    result = json.loads(recognizer.FinalResult() or "{}")
    return {"id": message.get("id"), "ok": True, "text": str(result.get("text", "") or "").strip()}


def audio_rms(data: bytes) -> int:
    if len(data) < 2:
        return 0
    sample_count = len(data) // 2
    total = 0
    for offset in range(0, sample_count * 2, 2):
        sample = int.from_bytes(data[offset : offset + 2], "little", signed=True)
        total += sample * sample
    return int(math.sqrt(total / sample_count))


def extract_vosk_text(payload: str, key: str = "text") -> str:
    try:
        data = json.loads(payload)
    except Exception:
        return ""
    return str(data.get(key, "") or "").strip()


def append_unique(parts: list[str], text: str) -> None:
    text = " ".join(text.split())
    if not text:
        return
    if parts:
        previous = parts[-1]
        if text == previous or text in previous:
            return
        if text.startswith(previous + " "):
            parts[-1] = text
            return
    parts.append(text)


def clamp_float(value: Any, default: float, minimum: float, maximum: float) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        number = default
    return max(minimum, min(maximum, number))


def default_input_device_id(sd: Any) -> int | None:
    try:
        device_id = sd.default.device[0]
    except Exception:
        return None
    if device_id is None or int(device_id) < 0:
        return None
    return int(device_id)


def list_microphones(message: dict[str, Any]) -> dict[str, Any]:
    import sounddevice as sd

    start_faster_whisper_warmup()
    default_id = default_input_device_id(sd)
    devices = []
    for index, device in enumerate(sd.query_devices()):
        channels = int(device.get("max_input_channels", 0) or 0)
        if channels <= 0:
            continue
        devices.append(
            {
                "id": str(index),
                "index": index,
                "name": str(device.get("name", f"Input {index}") or f"Input {index}"),
                "default": default_id == index,
                "channels": channels,
                "sample_rate": int(float(device.get("default_samplerate", 16000) or 16000)),
            }
        )
    return {"id": message.get("id"), "ok": True, "devices": devices, "default_device_id": "" if default_id is None else str(default_id)}


def start_faster_whisper_warmup() -> None:
    global FASTER_WHISPER_WARMUP_STARTED
    if VOICE_TRANSCRIBER.replace("_", "-") != "faster-whisper":
        return
    if FASTER_WHISPER_MODEL is not None or FASTER_WHISPER_WARMUP_STARTED:
        return
    FASTER_WHISPER_WARMUP_STARTED = True

    def warmup() -> None:
        with contextlib.suppress(Exception):
            load_faster_whisper_model()

    thread = threading.Thread(target=warmup, name="faster-whisper-warmup", daemon=True)
    thread.start()


def resolve_input_device(sd: Any, value: Any) -> int | None:
    selected = str(value or "").strip()
    if not selected:
        return None
    try:
        device_id = int(selected)
        sd.query_devices(device_id, kind="input")
        return device_id
    except Exception:
        pass
    selected_lower = selected.casefold()
    for index, device in enumerate(sd.query_devices()):
        if int(device.get("max_input_channels", 0) or 0) <= 0:
            continue
        if str(device.get("name", "") or "").casefold() == selected_lower:
            return index
    return None


def record_pcm_with_sample_rate(
    sd: Any,
    sample_rate: int,
    input_device: int | None,
    silence_seconds: float,
    start_timeout_seconds: float,
    max_seconds: float,
    rms_threshold: int,
) -> tuple[bytes, bool, int]:
    audio_queue: queue.Queue[bytes] = queue.Queue()
    status_seen: set[str] = set()

    def audio_callback(indata: bytes, _frames: int, _time_info: Any, status: Any) -> None:
        status_text = str(status or "").strip()
        if status_text and status_text not in status_seen:
            status_seen.add(status_text)
        audio_queue.put(bytes(indata))

    started_at = time.monotonic()
    speech_started = False
    last_voice_at: float | None = None
    noise_levels: list[int] = []
    voice_frames = 0
    pre_roll: list[bytes] = []
    chunks: list[bytes] = []
    all_chunks: list[bytes] = []
    max_level = 0
    blocksize = max(800, int(sample_rate * 0.1))
    pre_roll_blocks = 5

    with sd.RawInputStream(device=input_device, samplerate=sample_rate, blocksize=blocksize, dtype="int16", channels=1, callback=audio_callback):
        while True:
            now = time.monotonic()
            if now - started_at > max_seconds:
                break
            if not speech_started and now - started_at > start_timeout_seconds:
                break
            try:
                data = audio_queue.get(timeout=0.25)
            except queue.Empty:
                continue

            all_chunks.append(data)
            level = audio_rms(data)
            max_level = max(max_level, level)
            started_now = False

            if not speech_started:
                pre_roll.append(data)
                if len(pre_roll) > pre_roll_blocks:
                    pre_roll.pop(0)
                if len(noise_levels) < 8:
                    noise_levels.append(level)

            noise_floor = sorted(noise_levels)[len(noise_levels) // 2] if noise_levels else 0
            active_threshold = max(rms_threshold, int(noise_floor * VOICE_NOISE_MULTIPLIER))

            if level >= active_threshold:
                if not speech_started:
                    chunks.extend(pre_roll)
                    pre_roll.clear()
                    started_now = True
                speech_started = True
                last_voice_at = now
                voice_frames += 1

            if speech_started and not started_now:
                chunks.append(data)

            if speech_started and last_voice_at is not None and now - last_voice_at >= silence_seconds:
                break

    speech_detected = voice_frames >= VOICE_MIN_FRAMES
    pcm = b"".join(chunks if chunks else all_chunks)
    return pcm, speech_detected, max_level


def record_pcm_until_stopped(
    sd: Any,
    sample_rate: int,
    input_device: int | None,
    max_seconds: float,
    rms_threshold: int,
    stop_event: threading.Event,
) -> tuple[bytes, bool, int]:
    audio_queue: queue.Queue[bytes] = queue.Queue()
    status_seen: set[str] = set()

    def audio_callback(indata: bytes, _frames: int, _time_info: Any, status: Any) -> None:
        status_text = str(status or "").strip()
        if status_text and status_text not in status_seen:
            status_seen.add(status_text)
        audio_queue.put(bytes(indata))

    started_at = time.monotonic()
    chunks: list[bytes] = []
    noise_levels: list[int] = []
    voice_frames = 0
    max_level = 0
    blocksize = max(800, int(sample_rate * 0.1))

    with sd.RawInputStream(device=input_device, samplerate=sample_rate, blocksize=blocksize, dtype="int16", channels=1, callback=audio_callback):
        while not stop_event.is_set():
            if time.monotonic() - started_at > max_seconds:
                break
            try:
                data = audio_queue.get(timeout=0.25)
            except queue.Empty:
                continue

            chunks.append(data)
            level = audio_rms(data)
            max_level = max(max_level, level)
            if len(noise_levels) < 8:
                noise_levels.append(level)
            noise_floor = sorted(noise_levels)[len(noise_levels) // 2] if noise_levels else 0
            active_threshold = max(rms_threshold, int(noise_floor * VOICE_NOISE_MULTIPLIER))
            if level >= active_threshold:
                voice_frames += 1

    speech_detected = voice_frames >= VOICE_MIN_FRAMES
    return b"".join(chunks), speech_detected, max_level


def transcribe_vosk_pcm(pcm: bytes, sample_rate: int) -> str:
    if not pcm:
        return ""
    from vosk import KaldiRecognizer

    recognizer = KaldiRecognizer(load_voice_model(), sample_rate)
    for offset in range(0, len(pcm), 8000):
        recognizer.AcceptWaveform(pcm[offset : offset + 8000])
    result = json.loads(recognizer.FinalResult() or "{}")
    return str(result.get("text", "") or "").strip()


def load_faster_whisper_model() -> Any:
    global FASTER_WHISPER_MODEL
    if FASTER_WHISPER_MODEL is not None:
        return FASTER_WHISPER_MODEL
    with FASTER_WHISPER_MODEL_LOCK:
        if FASTER_WHISPER_MODEL is not None:
            return FASTER_WHISPER_MODEL
        from faster_whisper import WhisperModel

        FASTER_WHISPER_MODEL = WhisperModel(
            FASTER_WHISPER_MODEL_SIZE,
            device=FASTER_WHISPER_DEVICE,
            compute_type=FASTER_WHISPER_COMPUTE_TYPE,
        )
        return FASTER_WHISPER_MODEL


def pcm_to_float32_16k(pcm: bytes, sample_rate: int) -> Any:
    import numpy as np

    audio = np.frombuffer(pcm, dtype=np.int16).astype(np.float32) / 32768.0
    if sample_rate == 16000 or audio.size == 0:
        return audio

    duration = audio.size / float(sample_rate)
    target_size = max(1, int(duration * 16000))
    source_positions = np.linspace(0, audio.size - 1, num=audio.size, dtype=np.float32)
    target_positions = np.linspace(0, audio.size - 1, num=target_size, dtype=np.float32)
    return np.interp(target_positions, source_positions, audio).astype(np.float32)


def transcribe_faster_whisper_pcm(pcm: bytes, sample_rate: int) -> str:
    if not pcm:
        return ""
    kwargs: dict[str, Any] = {
        "beam_size": FASTER_WHISPER_BEAM_SIZE,
        "task": "transcribe",
        "condition_on_previous_text": False,
        "vad_filter": True,
        "vad_parameters": {"min_silence_duration_ms": 500},
        "no_speech_threshold": 0.45,
    }
    if FASTER_WHISPER_LANGUAGE:
        kwargs["language"] = FASTER_WHISPER_LANGUAGE
    segments, _info = load_faster_whisper_model().transcribe(pcm_to_float32_16k(pcm, sample_rate), **kwargs)
    accepted = []
    for segment in segments:
        text = segment.text.strip()
        if not text:
            continue
        if getattr(segment, "avg_logprob", 0.0) < FASTER_WHISPER_MIN_LOGPROB:
            continue
        if getattr(segment, "no_speech_prob", 0.0) > FASTER_WHISPER_MAX_NO_SPEECH:
            continue
        accepted.append(text)
    return " ".join(accepted).strip()


def write_temp_wav(pcm: bytes, sample_rate: int) -> Path:
    tmp = tempfile.NamedTemporaryFile(delete=False, suffix=".wav")
    tmp_path = Path(tmp.name)
    tmp.close()
    with wave.open(str(tmp_path), "wb") as wav_file:
        wav_file.setnchannels(1)
        wav_file.setsampwidth(2)
        wav_file.setframerate(sample_rate)
        wav_file.writeframes(pcm)
    return tmp_path


def transcribe_api_pcm(pcm: bytes, sample_rate: int) -> str:
    if not pcm:
        return ""
    api_key = voice_api_key()
    if not api_key:
        raise RuntimeError("VOICE_API_KEY пустой. Заполни .env.")

    tmp_path = write_temp_wav(pcm, sample_rate)
    try:
        client = OpenAI(api_key=api_key, base_url=voice_api_base_url())
        with tmp_path.open("rb") as audio_file:
            kwargs: dict[str, Any] = {
                "model": VOICE_API_MODEL,
                "file": audio_file,
            }
            if VOICE_API_LANGUAGE:
                kwargs["language"] = VOICE_API_LANGUAGE
            response = client.audio.transcriptions.create(**kwargs)
        return str(getattr(response, "text", "") or "").strip()
    finally:
        with contextlib.suppress(Exception):
            tmp_path.unlink(missing_ok=True)


def transcribe_recorded_pcm(pcm: bytes, sample_rate: int, speech_detected: bool, max_level: int) -> str:
    if not speech_detected and max_level < VOICE_MIN_TRANSCRIBE_RMS:
        return ""
    mode = VOICE_TRANSCRIBER.replace("_", "-")
    if mode in {"api", "openai", "remote", "whisper-api"}:
        return transcribe_api_pcm(pcm, sample_rate)
    if mode == "vosk":
        return transcribe_vosk_pcm(pcm, sample_rate)
    try:
        text = transcribe_faster_whisper_pcm(pcm, sample_rate)
        if text:
            return text
    except Exception:
        pass
    if speech_detected:
        return transcribe_vosk_pcm(pcm, sample_rate)
    return ""


def voice_transcriber_model() -> str:
    transcriber_mode = VOICE_TRANSCRIBER.replace("_", "-")
    if transcriber_mode in {"api", "openai", "remote", "whisper-api"}:
        return VOICE_API_MODEL
    if transcriber_mode == "faster-whisper":
        return FASTER_WHISPER_MODEL_SIZE
    return VOSK_MODEL_NAME


def start_voice(message: dict[str, Any]) -> dict[str, Any]:
    import sounddevice as sd

    request_id = str(message.get("request_id") or message.get("id") or "").strip()
    if not request_id:
        raise RuntimeError("request_id пустой.")

    with VOICE_RECORDINGS_LOCK:
        previous = VOICE_RECORDINGS.pop(request_id, None)
    if previous:
        previous["stop_event"].set()

    max_seconds = clamp_float(message.get("max_seconds"), VOICE_MAX_SECONDS, 5.0, 600.0)
    rms_threshold = int(clamp_float(message.get("rms_threshold"), VOICE_RMS_THRESHOLD, 50.0, 5000.0))
    input_device = resolve_input_device(sd, message.get("input_device"))
    device_info = sd.query_devices(input_device, kind="input") if input_device is not None else sd.query_devices(kind="input")
    default_rate = int(device_info.get("default_samplerate", 16000) or 16000)
    rates = [16000]
    if default_rate not in rates:
        rates.append(default_rate)

    recording: dict[str, Any] = {
        "stop_event": threading.Event(),
        "done_event": threading.Event(),
        "request_id": request_id,
        "input_device": input_device,
        "sample_rate": 16000,
        "pcm": b"",
        "speech_detected": False,
        "max_level": 0,
        "error": None,
        "started_at": time.monotonic(),
    }

    def worker() -> None:
        last_error: Exception | None = None
        try:
            for sample_rate in rates:
                try:
                    pcm, speech_detected, max_level = record_pcm_until_stopped(
                        sd,
                        sample_rate,
                        input_device,
                        max_seconds,
                        rms_threshold,
                        recording["stop_event"],
                    )
                    recording["sample_rate"] = sample_rate
                    recording["pcm"] = pcm
                    recording["speech_detected"] = speech_detected
                    recording["max_level"] = max_level
                    recording["error"] = None
                    return
                except Exception as exc:
                    last_error = exc
                    if recording["stop_event"].is_set():
                        break
            recording["error"] = last_error or RuntimeError("Не удалось записать микрофон.")
        finally:
            recording["done_event"].set()

    recording["thread"] = threading.Thread(target=worker, name=f"voice-record-{request_id}", daemon=True)
    with VOICE_RECORDINGS_LOCK:
        VOICE_RECORDINGS[request_id] = recording
    recording["thread"].start()

    return {
        "id": message.get("id"),
        "ok": True,
        "request_id": request_id,
        "meta": {
            "transcriber": VOICE_TRANSCRIBER,
            "model": voice_transcriber_model(),
            "manual_stop": True,
            "max_seconds": max_seconds,
        },
    }


def stop_voice(message: dict[str, Any]) -> dict[str, Any]:
    request_id = str(message.get("request_id") or "").strip()
    with VOICE_RECORDINGS_LOCK:
        recording = VOICE_RECORDINGS.pop(request_id, None)
    if not recording:
        raise RuntimeError("Активная запись микрофона не найдена.")

    recording["stop_event"].set()
    if not recording["done_event"].wait(timeout=10):
        raise RuntimeError("Микрофон не остановился за 10 секунд.")
    if recording.get("error"):
        raise RuntimeError(f"Не удалось записать микрофон: {recording['error']}")

    sample_rate = int(recording.get("sample_rate") or 16000)
    pcm = bytes(recording.get("pcm") or b"")
    speech_detected = bool(recording.get("speech_detected"))
    max_level = int(recording.get("max_level") or 0)
    text = transcribe_recorded_pcm(pcm, sample_rate, speech_detected, max_level)

    return {
        "id": message.get("id"),
        "ok": True,
        "text": text,
        "meta": {
            "transcriber": VOICE_TRANSCRIBER,
            "model": voice_transcriber_model(),
            "sample_rate": sample_rate,
            "speech_detected": speech_detected,
            "max_level": max_level,
            "manual_stop": True,
        },
    }


def cancel_voice(message: dict[str, Any]) -> dict[str, Any]:
    request_id = str(message.get("request_id") or "").strip()
    with VOICE_RECORDINGS_LOCK:
        recording = VOICE_RECORDINGS.pop(request_id, None)
    if recording:
        recording["stop_event"].set()
    return {"id": message.get("id"), "ok": True}


def record_voice(message: dict[str, Any]) -> dict[str, Any]:
    import sounddevice as sd

    silence_seconds = clamp_float(message.get("silence_seconds"), VOICE_SILENCE_SECONDS, 0.4, 3.0)
    start_timeout_seconds = clamp_float(message.get("start_timeout_seconds"), VOICE_START_TIMEOUT_SECONDS, 2.0, 20.0)
    max_seconds = clamp_float(message.get("max_seconds"), VOICE_MAX_SECONDS, 5.0, 60.0)
    rms_threshold = int(clamp_float(message.get("rms_threshold"), VOICE_RMS_THRESHOLD, 50.0, 5000.0))
    input_device = resolve_input_device(sd, message.get("input_device"))
    device_info = sd.query_devices(input_device, kind="input") if input_device is not None else sd.query_devices(kind="input")
    default_rate = int(device_info.get("default_samplerate", 16000) or 16000)
    rates = [16000]
    if default_rate not in rates:
        rates.append(default_rate)
    transcriber_model = voice_transcriber_model()

    last_error: Exception | None = None
    for sample_rate in rates:
        try:
            pcm, speech_detected, max_level = record_pcm_with_sample_rate(
                sd,
                sample_rate,
                input_device,
                silence_seconds,
                start_timeout_seconds,
                max_seconds,
                rms_threshold,
            )
            text = transcribe_recorded_pcm(pcm, sample_rate, speech_detected, max_level)
            return {
                "id": message.get("id"),
                "ok": True,
                "text": text,
                "meta": {
                    "transcriber": VOICE_TRANSCRIBER,
                    "model": transcriber_model,
                    "sample_rate": sample_rate,
                    "speech_detected": speech_detected,
                    "max_level": max_level,
                },
            }
        except Exception as exc:
            last_error = exc
    raise RuntimeError(f"Не удалось записать микрофон: {last_error}")


def handle_message(message: dict[str, Any]) -> dict[str, Any]:
    message_type = message.get("type")
    if message_type == "ping":
        return {"id": message.get("id"), "ok": True, "host": HOST_NAME}
    if message_type == "create_task_plan":
        return create_task_plan(message)
    if message_type == "plan_step":
        return execute_plan_step(message)
    if message_type == "analyze_progress":
        return analyze_progress(message)
    if message_type == "list_microphones":
        return list_microphones(message)
    if message_type == "recognize_audio":
        return recognize_audio(message)
    if message_type == "start_voice":
        return start_voice(message)
    if message_type == "stop_voice":
        return stop_voice(message)
    if message_type == "cancel_voice":
        return cancel_voice(message)
    if message_type == "record_voice":
        return record_voice(message)
    return {"id": message.get("id"), "ok": False, "error": f"Unknown message type: {message_type}"}


def main() -> None:
    while True:
        message = read_message()
        if message is None:
            break
        try:
            send_message(handle_message(message))
        except Exception as exc:
            print(f"native host error: {exc}", file=sys.stderr, flush=True)
            send_message(error_response(message, exc))


if __name__ == "__main__":
    main()
