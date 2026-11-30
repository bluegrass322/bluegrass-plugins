#!/usr/bin/env python3
"""UserPromptSubmit hook that proofreads the user's English prompts before they reach the main session.

The review runs in a separate `claude -p` session so that none of the proofreading conversation
enters the main session's context. Because a UserPromptSubmit hook cannot rewrite the prompt,
the hook blocks each draft and only lets a confirmation command (`:ok` / `:raw`) through,
injecting the confirmed prompt as additionalContext.
"""

from __future__ import annotations

import json
import logging
import os
import re
import subprocess
import sys
import time
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

logger = logging.getLogger("english_proofreader")

CHILD_ENV_FLAG = "ENGLISH_PROOFREADER_CHILD"
SKILL_NAME = "refining-english-prompts:refining-english-prompts"
PROOFREADER_MODEL = "sonnet"

BASE_DIR = Path.home() / ".claude" / "english-proofreader"
STATE_DIR = BASE_DIR / "state"
WORKSPACE_DIR = BASE_DIR / "workspace"

STATE_TTL_SECONDS = 30 * 60
PROOFREADER_TIMEOUT_SECONDS = 150
MIN_LATIN_RATIO = 0.5
# Code spans and identifiers (snake_case, camelCase, paths) are not prose, yet they would
# otherwise inflate the Latin ratio of a Japanese instruction such as "foo_bar を使う".
NON_PROSE_PATTERN = re.compile(
    r"`[^`]*`|[\w./-]*(?:[a-z][A-Z]|\w[_./]\w)[\w./-]*", re.ASCII
)

UUID_PATTERN = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
)
CONFIRM_COMMANDS = {":ok": "ok", ":raw": "raw", ":cancel": "cancel"}
OPERATIONS_HINT = ":ok 改善案を送信 / :raw 原文を送信 / :cancel 破棄 / それ以外の入力は添削者へのフィードバック"

REVIEW_SCHEMA: dict[str, Any] = {
    "type": "object",
    "properties": {
        "improved_prompt": {"type": "string"},
        "corrections": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "before": {"type": "string"},
                    "after": {"type": "string"},
                    "reason_ja": {"type": "string"},
                },
                "required": ["before", "after", "reason_ja"],
            },
        },
        "overall_comment_ja": {"type": "string"},
        "reply_ja": {"type": "string"},
    },
    "required": ["improved_prompt", "corrections", "overall_comment_ja", "reply_ja"],
}

Review = dict[str, Any]
State = dict[str, Any]
HookOutput = dict[str, Any]
Proofreader = Callable[[str, str, bool], Review]


def main() -> int:
    """Hook entry point; never exits non-zero so that a bug cannot wedge the session."""
    if os.environ.get(CHILD_ENV_FLAG):
        return 0

    try:
        hook_input = json.load(sys.stdin)
    except json.JSONDecodeError:
        return 0

    if not isinstance(hook_input, dict):
        return 0

    env = Env(
        state_dir=STATE_DIR,
        proofread=run_proofreader,
        now=time.time,
        new_id=lambda: str(uuid.uuid4()),
    )

    try:
        output = decide_hook_output(hook_input, env)
    # Top-level guard: any bug must let the prompt through rather than wedge the session.
    except Exception as e:
        logger.exception("english_proofreader failed")
        output = emit_warning(
            f"内部エラーのため原文のまま送信しました（{type(e).__name__}）"
        )
    if output is not None:
        print(json.dumps(output, ensure_ascii=False))

    return 0


@dataclass(frozen=True)
class Env:
    """Side-effecting dependencies of `decide_hook_output`, injectable for tests."""

    state_dir: Path
    proofread: Proofreader
    now: Callable[[], float]
    new_id: Callable[[], str]


def decide_hook_output(hook_input: dict[str, Any], env: Env) -> HookOutput | None:
    """Process one UserPromptSubmit event; None means let the prompt through untouched."""
    prompt = hook_input.get("prompt")
    if not isinstance(prompt, str):
        return None
    try:
        path = state_path(env.state_dir, hook_input.get("session_id"))
    except ValueError:
        return None
    state = load_state(path, env.now())
    action = classify_prompt(prompt, state is not None)

    if action == "review":
        try:
            return _review_and_block(
                build_first_message(prompt), env.new_id(), False, prompt, path, env
            )
        except ProofreadError as e:
            return emit_warning(f"添削に失敗したため原文のまま送信しました（{e}）")
    if state is None or action == "passthrough":
        return None
    if action == "feedback":
        try:
            return _review_and_block(
                build_feedback_message(prompt),
                state["proofreader_session_id"],
                True,
                state["original"],
                path,
                env,
            )
        # Any failure here, even a bug, must block: failing open would leak the feedback
        # into the main session.
        except Exception as e:
            logger.exception("Feedback round failed")
            return emit_block(
                f"[英文添削] 添削者への送信に失敗しました（{type(e).__name__}: {e}）\n\n{OPERATIONS_HINT}"
            )
    clear_state(path)
    if action == "ok":
        return emit_inject(state["improved"])
    if action == "raw":
        return emit_inject(state["original"])
    return emit_block("[英文添削] 添削中のプロンプトを破棄しました。")


def state_path(state_dir: Path, session_id: object) -> Path:
    """Return the state file for a session; the UUID check prevents path traversal."""
    if not is_uuid(session_id):
        raise ValueError("session_id must be a UUID")
    return state_dir / f"{session_id}.json"


def is_uuid(value: object) -> bool:
    """Return True for a canonical lowercase UUID string."""
    return isinstance(value, str) and bool(UUID_PATTERN.match(value))


def load_state(path: Path, now: float) -> State | None:
    """Load a pending review, discarding it when expired or malformed."""
    try:
        state = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, json.JSONDecodeError):
        logger.exception("Unreadable state file")
        return None
    # proofreader_session_id ends up on the claude command line, so a tampered value must never pass.
    valid = (
        isinstance(state, dict)
        and is_uuid(state.get("proofreader_session_id"))
        and isinstance(state.get("original"), str)
        and isinstance(state.get("improved"), str)
        and isinstance(state.get("updated_at"), (int, float))
    )
    if not valid or now - state["updated_at"] > STATE_TTL_SECONDS:
        clear_state(path)
        return None
    return state


def clear_state(path: Path) -> None:
    """Remove the state file if present."""
    path.unlink(missing_ok=True)


def classify_prompt(prompt: str, has_pending_review: bool) -> str:
    """Decide what the hook does: passthrough, review, feedback, ok, raw or cancel."""
    stripped = prompt.strip()
    # "<" marks harness-originated turns such as task notifications, which are not user prose.
    if not stripped or stripped.startswith(("/", "<")):
        return "passthrough"
    command = CONFIRM_COMMANDS.get(stripped.lower())
    if has_pending_review:
        return command or "feedback"
    if command or not is_mostly_english(stripped):
        return "passthrough"
    return "review"


def is_mostly_english(text: str) -> bool:
    """Return True when Latin letters dominate the other letters (e.g. kana and kanji) in prose."""
    text = NON_PROSE_PATTERN.sub(" ", text)
    latin = sum(1 for ch in text if ch.isascii() and ch.isalpha())
    other = sum(1 for ch in text if not ch.isascii() and ch.isalpha())
    return latin > 0 and latin / (latin + other) >= MIN_LATIN_RATIO


def _review_and_block(
    message: str,
    proofreader_session_id: str,
    resume: bool,
    original: str,
    path: Path,
    env: Env,
) -> HookOutput:
    """Ask the proofreader, remember the result as pending, and show it to the user."""
    review = env.proofread(message, proofreader_session_id, resume)
    # Render before saving so that a malformed review never leaves a pending state behind.
    output = emit_block(format_review(review))
    save_state(
        path,
        {
            "proofreader_session_id": proofreader_session_id,
            "original": original,
            "improved": review["improved_prompt"].strip(),
            "updated_at": env.now(),
        },
    )
    return output


def run_proofreader(message: str, proofreader_session_id: str, resume: bool) -> Review:
    """Send a message to the isolated review session and return its review."""
    WORKSPACE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        # The prompt goes through stdin, never through a shell, so it cannot inject commands.
        proc = subprocess.run(
            build_proofreader_command(proofreader_session_id, resume),
            input=message,
            # returncode is inspected below to build a ProofreadError with stderr attached.
            check=False,
            capture_output=True,
            text=True,
            timeout=PROOFREADER_TIMEOUT_SECONDS,
            # A dedicated cwd keeps review sessions out of the user's project history.
            cwd=WORKSPACE_DIR,
            env={**os.environ, CHILD_ENV_FLAG: "1"},
        )
    except subprocess.TimeoutExpired as e:
        raise ProofreadError(f"timed out after {PROOFREADER_TIMEOUT_SECONDS}s") from e
    except OSError as e:
        raise ProofreadError(f"could not start claude: {e}") from e
    if proc.returncode != 0:
        raise ProofreadError(
            f"claude exited with {proc.returncode}: {(proc.stderr or proc.stdout)[-300:]}"
        )
    return parse_proofreader_output(proc.stdout)


def build_proofreader_command(proofreader_session_id: str, resume: bool) -> list[str]:
    """Build the argv for the isolated review session."""
    return [
        "claude",
        "-p",
        "--resume" if resume else "--session-id",
        proofreader_session_id,
        "--model",
        PROOFREADER_MODEL,
        "--tools",
        "",
        "--output-format",
        "json",
        "--json-schema",
        json.dumps(REVIEW_SCHEMA),
        # Without this the child would run this very hook again and recurse.
        "--settings",
        json.dumps({"disableAllHooks": True}),
    ]


class ProofreadError(Exception):
    """The review session failed or returned something unusable."""


def parse_proofreader_output(stdout: str) -> Review:
    """Extract the schema-checked review from `claude -p --output-format json` output."""
    try:
        data = json.loads(stdout)
    except json.JSONDecodeError as e:
        raise ProofreadError("output is not JSON") from e
    if not isinstance(data, dict):
        raise ProofreadError("output is not an object")
    if data.get("is_error"):
        raise ProofreadError(f"review session failed: {str(data.get('result'))[:200]}")
    review = data.get("structured_output")
    # The schema allows an empty string, which would hand the main session an empty prompt.
    improved = review.get("improved_prompt") if isinstance(review, dict) else None
    if not isinstance(improved, str) or not improved.strip():
        raise ProofreadError("review has no improved_prompt")
    return review


def format_review(review: Review) -> str:
    """Render a schema-conforming review for the user in Japanese."""
    lines = ["[英文添削]"]
    if review["reply_ja"].strip():
        lines += ["", "■ 回答", review["reply_ja"].strip()]
    lines += ["", "■ 修正点"]
    for i, c in enumerate(review["corrections"], 1):
        lines += [f"{i}. {c['before']} → {c['after']}", f"   {c['reason_ja']}"]
    if not review["corrections"]:
        lines.append("なし")
    if review["overall_comment_ja"].strip():
        lines += ["", "■ 総評", review["overall_comment_ja"].strip()]
    lines += ["", "■ 改善案", review["improved_prompt"].strip(), "", OPERATIONS_HINT]
    return "\n".join(lines)


def emit_block(reason: str) -> HookOutput:
    """Stop the prompt; `reason` is shown to the user only and never enters the model context."""
    return {
        "decision": "block",
        "reason": reason,
        "hookSpecificOutput": {
            "hookEventName": "UserPromptSubmit",
            "suppressOriginalPrompt": True,
        },
    }


def save_state(path: Path, state: State) -> None:
    """Write state readable only by the owner, since it holds prompt text."""
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False)


def build_first_message(prompt: str) -> str:
    """Build the message that starts a review session through the skill."""
    return f"/{SKILL_NAME}\n{_wrap('prompt_to_review', prompt)}"


def _wrap(tag: str, body: str) -> str:
    """Wrap body in a tag, neutralizing any closing tag inside it so the payload cannot escape."""
    escaped = body.replace("</" + tag, "<\\/" + tag)
    return f"<{tag}>\n{escaped}\n</{tag}>"


def emit_warning(message: str) -> HookOutput:
    """Let the prompt through unchanged while warning the user."""
    return {"systemMessage": f"[英文添削] {message}"}


def build_feedback_message(feedback: str) -> str:
    """Build the message that continues a review session with the user's feedback."""
    return _wrap("user_feedback", feedback)


def emit_inject(prompt: str) -> HookOutput:
    """Let the confirmation command through and hand the model the confirmed prompt instead."""
    context = (
        "The user's actual message for this turn is the prompt inside <user_prompt> below. "
        "The text they literally typed is only a confirmation command for a local prompt-review tool; "
        "ignore it and respond to the prompt below exactly as if the user had typed it.\n"
        + _wrap("user_prompt", prompt)
    )
    return {
        "hookSpecificOutput": {
            "hookEventName": "UserPromptSubmit",
            "additionalContext": context,
        }
    }


if __name__ == "__main__":
    sys.exit(main())

