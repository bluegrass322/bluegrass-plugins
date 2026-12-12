import type {
  EngineInterface,
  ModelCompleteRequest,
  ModelCompleteResult,
  PaneOpenArgs,
  PromptSubmitInput,
  Register,
  RenderElement,
  RenderInput,
  UiOpenResult,
} from "claude-code";

const DISCARDED_REASON = "[英文添削] プロンプトを破棄しました。";

export const register: Register = (on) => {
  on("prompt.submit", async ($, e, next) => {
    if (!shouldReview(e)) {
      return next(e);
    }

    let session: ReviewSession;
    try {
      session = await startReview($, e.text);
    } catch (error) {
      $.ui.log(`添削に失敗したため原文のまま送信しました（${describeError(error)}）`);

      return next(e);
    }

    const outcome = await confirmChoice($, session);
    if (outcome.kind === "unplaced") {
      $.ui.log(`添削結果を表示できないため原文のまま送信しました（${outcome.reason}）`);

      return next(e);
    }

    const { choice, review } = outcome;
    switch (choice) {
      case SEND_IMPROVED:
        return next({ ...e, text: review.improved_prompt });
      case SEND_ORIGINAL:
        return next(e);
      case DISCARD:
        return { drop: DISCARDED_REASON };
      default:
        return assertNever(choice);
    }
  });

  on("ui.render", { component: "Pane", requestId: PANE_ID }, ($, e, next) => {
    return shownView === null ? next(e) : drawPane($, e, shownView);
  });
};

// ---- Deciding whether a prompt is reviewed ----

// Code spans and identifiers (snake_case, camelCase, paths) are not prose, yet they would
// otherwise inflate the Latin ratio of a Japanese instruction such as "foo_bar を使う".
const NON_PROSE_PATTERN = /`[^`]*`|[\w./-]*(?:[a-z][A-Z]|\w[_./]\w)[\w./-]*/g;
const MIN_LATIN_RATIO = 0.5;

interface PromptTypedByUser extends PromptSubmitInput {
  origin: { kind: "composer" };
  isMeta?: never;
  command?: never;
}

const shouldReview = (submission: PromptSubmitInput): boolean => {
  return isTypedByUser(submission) && isMostlyEnglish(submission.text);
};

const isMostlyEnglish = (text: string): boolean => {
  const prose = text.replace(NON_PROSE_PATTERN, " ");
  const latin = countMatches(prose, /[A-Za-z]/g);
  const other = countMatches(prose, /(?![A-Za-z])\p{L}/gu);

  return (latin > 0) && ((latin / (latin + other)) >= MIN_LATIN_RATIO);
};

const countMatches = (text: string, pattern: RegExp): number => {
  return text.match(pattern)?.length ?? 0;
};

const isTypedByUser = (submission: PromptSubmitInput): submission is PromptTypedByUser => {
  return (
    submission.origin.kind === "composer" &&
    submission.isMeta !== true &&
    submission.command === undefined
  );
};

// ---- Proofreading with the model ----

// The default cap of 1024 tokens cuts off a full prompt with its explanations.
const INSTRUCTIONS_PATH = "prompts/proofreader.md";

const PROOFREADER_MAX_TOKENS = 8192;
const PROOFREADER_MODEL = "sonnet";
const PROOFREADER_TIMEOUT_MS = 150_000;

// The API rejects a structured-output schema whose objects allow extra properties.
const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    improved_prompt: { type: "string" },
    corrections: {
      type: "array",
      items: {
        type: "object",
        properties: {
          before: { type: "string" },
          after: { type: "string" },
          reason_ja: { type: "string" },
        },
        required: ["before", "after", "reason_ja"],
        additionalProperties: false,
      },
    },
    overall_comment_ja: { type: "string" },
    reply_ja: { type: "string" },
  },
  required: ["improved_prompt", "corrections", "overall_comment_ja", "reply_ja"],
  additionalProperties: false,
};

type ApiMessage = Extract<
  ModelCompleteRequest["prompt"],
  readonly { role: string }[]
>[number];

interface Correction {
  before: string;
  after: string;
  reason_ja: string;
}

interface Review {
  improved_prompt: string;
  corrections: Correction[];
  overall_comment_ja: string;
  reply_ja: string;
}

interface ReviewSession {
  history: readonly ApiMessage[];
  review: Review;
}

type UnansweredReply = Extract<
  ModelCompleteResult,
  { isAnswered: false }
>;

interface ReviewParsed {
  isParsed: true;
  review: Review;
}

interface ReviewRejected {
  isParsed: false;
  reason: string;
}

type ParsedReview = ReviewParsed | ReviewRejected;

class ProofreadError extends Error {
  override name = "ProofreadError";
}

const startReview = async ($: EngineInterface, draft: string): Promise<ReviewSession> => {
  const history = openingHistory(draft);
  const review = await proofread($, history);

  return { history, review };
};

const openingHistory = (draft: string): readonly ApiMessage[] => {
  return [userMessage(wrap("prompt_to_review", draft))];
};

const userMessage = (text: string): ApiMessage => {
  return {
    role: "user",
    content: [{
      type: "text", text
    }]
  };
};

/** Wraps body in a tag, neutralizing any closing tag inside it so the payload cannot escape. */
const wrap = (tag: string, body: string): string => {
  const escaped = body.replaceAll(`</${tag}`, `<\\/${tag}`);

  return `<${tag}>\n${escaped}\n</${tag}>`;
};

const proofread = async (
  $: EngineInterface,
  history: readonly ApiMessage[]
): Promise<Review> => {
  const instructions = await $.fs.read(`${$.plugin.root}/${INSTRUCTIONS_PATH}`);

  // The request stays a literal here: validate cannot read one built elsewhere, and then also lists $.model.fork.
  const reply = await $.model.complete({
    model: PROOFREADER_MODEL,
    system: instructions,
    prompt: history,
    schema: REVIEW_SCHEMA,
    maxTokens: PROOFREADER_MAX_TOKENS,
    timeoutMs: PROOFREADER_TIMEOUT_MS,
  });
  if (!reply.isAnswered) {
    throw new ProofreadError(describeUnanswered(reply));
  }

  const parsed = parseReview(reply.text);
  if (!parsed.isParsed) {
    throw new ProofreadError(parsed.reason);
  }

  return parsed.review;
};

const describeUnanswered = (reply: UnansweredReply): string => {
  switch (reply.reason) {
    case "api-error":
      return `api-error: ${reply.status ?? "no status"} ${reply.error}`;
    case "empty-reply":
    case "aborted":
      return reply.reason;
    default:
      return assertNever(reply);
  }
};

const parseReview = (text: string): ParsedReview => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { isParsed: false, reason: "reply is not JSON" };
  }

  if (!isReview(value)) {
    return { isParsed: false, reason: "reply does not match the review schema" };
  }

  const improved = value.improved_prompt.trim();
  // The schema allows an empty string, which would hand the main session an empty prompt.
  if (improved === "") {
    return { isParsed: false, reason: "review has no improved prompt" };
  }

  return { isParsed: true, review: { ...value, improved_prompt: improved } };
};

const isReview = (value: unknown): value is Review => {
  if (!isRecord(value)) {
    return false;
  }

  const hasTextFields =
    typeof value.improved_prompt === "string" &&
    typeof value.overall_comment_ja === "string" &&
    typeof value.reply_ja === "string";

  const hasValidCorrections =
    Array.isArray(value.corrections) &&
    value.corrections.every(isCorrection);

  return hasTextFields && hasValidCorrections;
};

const isCorrection = (value: unknown): value is Correction => {
  if (!isRecord(value)) {
    return false;
  }

  return (
    typeof value.before === "string" &&
    typeof value.after === "string" &&
    typeof value.reason_ja === "string"
  );
};

const revise = async (
  $: EngineInterface,
  session: ReviewSession,
  feedback: string
): Promise<ReviewSession> => {
  const history = historyWithFeedback(session, feedback);

  return { history, review: await proofread($, history) };
};

const historyWithFeedback = (session: ReviewSession, feedback: string): readonly ApiMessage[] => {
  return [
    ...session.history,
    assistantMessage(JSON.stringify(session.review)),
    userMessage(wrap("user_feedback", feedback)),
  ];
};

const assistantMessage = (text: string): ApiMessage => {
  return {
    role: "assistant",
    content: [{
      type: "text", text
    }]
  };
};

// ---- Confirming the review with the user in the pane ----

const PANE_ID = "refining-english-prompts";
const PANE_TITLE = "英文添削";
const PANE_MAX_ROWS = 40;

const FEEDBACK_INPUT_KEY = "feedback";
const REVISING_STATUS = "英文添削: 再添削中…";

const SEND_IMPROVED = "改善案を送信";
const SEND_ORIGINAL = "原文を送信";
const DISCARD = "破棄";
const CHOICES = [SEND_IMPROVED, SEND_ORIGINAL, DISCARD] as const;

const BUTTON_KEYS = {
  [SEND_IMPROVED]: "send-improved",
  [SEND_ORIGINAL]: "send-original",
  [DISCARD]: "discard",
} as const satisfies Record<(typeof CHOICES)[number], string>;

type Choice = (typeof CHOICES)[number];

interface ChoiceAnswer {
  kind: "choice";
  choice: Choice;
}

interface FeedbackAnswer {
  kind: "feedback";
  text: string;
}

type Answer = ChoiceAnswer | FeedbackAnswer;

/** What the pane draws: the review being confirmed, and a notice when the last revision failed. */
interface PaneView {
  review: Review;
  notice?: string;
}

/** No surface placed the pane, so the user never saw the review. */
interface Unplaced {
  kind: "unplaced";
  reason: string;
}

interface Decision {
  kind: "decided";
  choice: Choice;
  review: Review;
}

const DISCARD_ANSWER: ChoiceAnswer = {
  kind: "choice",
  choice: DISCARD
};

// Prompts are submitted one at a time, so one pane is ever open; the render hook reads it from here.
let shownView: PaneView | null = null;

/** Shows each review and asks until the user picks a choice, revising on every piece of feedback. */
const confirmChoice = async (
  $: EngineInterface,
  initial: ReviewSession
): Promise<Decision | Unplaced> => {
  let session = initial;
  let notice: string | undefined;

  for (;;) {
    const answer = await askInPane($, paneView(session.review, notice));

    if (answer.kind === "unplaced") {
      return answer;
    }
    if (answer.kind === "choice") {
      return {
        kind: "decided",
        choice: answer.choice,
        review: session.review
      };
    }

    // A failed revision asks again over the last good review, so nothing is sent that the user did not choose.
    $.ui.status(REVISING_STATUS);
    try {
      session = await revise($, session, answer.text);
      notice = undefined;
    } catch (error) {
      notice = revisionFailedNotice(error);
    } finally {
      $.ui.status(undefined);
    }
  }
};

/** Opens the pane and waits for it to close; Escape or a failure while it is open counts as a discard. */
const askInPane = async (
  $: EngineInterface,
  view: PaneView
): Promise<Answer | Unplaced> => {
  shownView = view;

  try {
    const closed = await $.ui.open(paneOpenArgs(view));

    return answerFrom(closed);
  } catch {
    return DISCARD_ANSWER;
  } finally {
    shownView = null;
  }
};

/** What the closed pane says the user wants; a pane closed without an answer (Escape) counts as a discard. */
const answerFrom = (closed: UiOpenResult): Answer | Unplaced => {
  if (!closed.isPlaced) {
    return { kind: "unplaced", reason: closed.reason };
  }

  if (isAnswer(closed.value)) {
    return closed.value;
  } else {
    return DISCARD_ANSWER;
  }
};

const isAnswer = (value: unknown): value is Answer => {
  if (!isRecord(value)) {
    return false;
  }
  if (value.kind === "choice") {
    return CHOICES.some((choice) => {
      return choice === value.choice;
    });
  }

  return (value.kind === "feedback") && (typeof value.text === "string");
};

const paneOpenArgs = (view: PaneView): PaneOpenArgs => {
  return {
    id: PANE_ID,
    title: PANE_TITLE,
    focus: true,
    closeOnEscape: true,
    holdToasts: true,
    // The dock beside the transcript is at most 45% wide; the whole window gives the review its width.
    placement: "full",
    rows: paneRows(view),
    wait: true,
  };
};

const paneRows = (view: PaneView): number => {
  const reviewRows = formatReviewMarkdown(view.review).split("\n").length;
  const controlRows = 6 + (view.notice === undefined ? 0 : 2);

  return Math.min(PANE_MAX_ROWS, reviewRows + controlRows);
};

const paneView = (review: Review, notice: string | undefined): PaneView => {
  return notice === undefined ? { review } : { review, notice };
};

const revisionFailedNotice = (error: unknown): string => {
  return `再添削に失敗しました（${describeError(error)}）。直前の添削結果から選び直してください。`;
};

const drawPane = (
  $: EngineInterface,
  render: RenderInput<"Pane">,
  view: PaneView
): RenderElement => {
  const { Box, Text, Markdown, Input, Button } = $.ui.resolve(render);
  const closeWith = (answer: Answer) => {
    return () => {
      return $.ui.close({ id: PANE_ID, value: answer });
    };
  };

  return Box({
    flexDirection: "column",
    paddingX: 1,
    children: [
      view.notice === undefined ? null : Text({ color: "red", children: view.notice }),
      Markdown({ key: "review", text: formatReviewMarkdown(view.review) }),
      Input({
        key: FEEDBACK_INPUT_KEY,
        label: "フィードバック",
        placeholder: "添削者への質問や修正の依頼（日本語可）",
        submitLabel: "送信",
        onSubmit: (text) => {
          if (text.trim()) {
            void closeWith({ kind: "feedback", text })();
          }
        },
      }),
      Box({
        key: "choices",
        gap: 2,
        children: CHOICES.map((choice, i) => {
          return Button({
            key: BUTTON_KEYS[choice],
            label: choice,
            hotkey: String(i + 1),
            ...(choice === SEND_IMPROVED ? { autoFocus: true as const } : {}),
            onPress: closeWith({ kind: "choice", choice }),
          });
        }),
      }),
    ],
  });
};

// ---- Formatting the review as markdown ----

const formatReviewMarkdown = (review: Review): string => {
  const blocks: string[] = [];
  if (review.reply_ja.trim()) {
    blocks.push("## 回答", review.reply_ja.trim());
  }

  blocks.push("## 修正点", formatCorrections(review.corrections));
  if (review.overall_comment_ja.trim()) {
    blocks.push("## 総評", review.overall_comment_ja.trim());
  }

  // A code block shows the prompt verbatim, so markdown in it is not rendered away.
  blocks.push("## 改善案", codeBlock(review.improved_prompt));

  return blocks.join("\n\n");
};

/** A fence longer than any backtick run inside, so the text cannot close the block early. */
const codeBlock = (text: string): string => {
  const fence = "`".repeat(Math.max(3, longestBacktickRun(text) + 1));

  return `${fence}\n${text}\n${fence}`;
};

const longestBacktickRun = (text: string): number => {
  return Math.max(
    0,
    ...(text.match(/`+/g) ?? []).map((run) => {
      return run.length;
    }),
  );
};

const formatCorrections = (corrections: readonly Correction[]): string => {
  if (corrections.length === 0) {
    return "なし";
  }

  const listItems = corrections.map((correction, i) => {
    const change = `${inlineCode(correction.before)} → ${inlineCode(correction.after)}`;

    return `${i + 1}. ${change}\n   ${correction.reason_ja}`;
  });

  return listItems.join("\n");
};

const inlineCode = (text: string): string => {
  const delimiter = "`".repeat(longestBacktickRun(text) + 1);
  const padding = text.startsWith("`") || text.endsWith("`") ? " " : "";

  return `${delimiter}${padding}${text}${padding}${delimiter}`;
};

// ---- Shared helpers ----

const assertNever = (value: never): never => {
  throw new Error(`unexpected value: ${String(value)}`);
};

const describeError = (error: unknown): string => {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
};

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === "object" && value !== null && !Array.isArray(value);
};
