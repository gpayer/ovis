import type { QueuedQuestion } from "./codex.ts";
import type { InteractivePrompt } from "../../../../packages/protocol/protocol.ts";
import { cleanLine, findLastIndex, finishPrompt, isDivider, normalizeText, own, publicPrompt, type ParsedPrompt } from "../../dialogs/shared.ts";
import { CODEX_ASYNC_ASK_HINT_RE, CODEX_QUEUE_HEADER_RE } from "../../dialogs/codex.ts";
import { sameText } from "../../dialogs/omo.ts";

const CODEX_QUEUE_COUNT_RE = /^\?\s*(\d+)\s+questions?\b/;

const arrows = new Map([["↑", "up"], ["↓", "down"], ["←", "left"], ["→", "right"]]);
const modifiers = ["ctrl", "alt", "shift"];

// The hint is terminal output. Build one named chord, never a sequence, plain text or
// a control character (e.g. Ctrl+C). Modified arrows and Alt+alphanumerics work in legacy mode too.
function queueOpenKey(hint: string): string | null {
  const chord = /^((?:[a-z]+\+){1,3}[a-z0-9↑↓←→]+) to answer$/i.exec(hint);
  if (!chord) return null;
  const parts = chord[1]!.toLowerCase().split("+");
  const key = parts.pop()!;
  if (parts.length === 1 && parts[0] === "alt" && /^[a-z0-9]$/.test(key)) return `alt+${key}`;
  // Canonicalize modifier order and reject unknown or repeated modifiers.
  const mods = modifiers.filter(mod => parts.includes(mod));
  if (mods.length !== parts.length) return null;
  const direction = arrows.get(key) ?? key;
  return /^(up|down|left|right)$/.test(direction) ? [...mods, direction].join("+") : null;
}

interface QueueInfo { count: number; openKey: string | null }

/**
 * In Codex, a message of the user's own waiting to be submitted replaces the questions' block
 * (alt+↑ then opens nothing, checked on Codex 0.156.1), and an open question (its "enter submit …
 * skip" hint) or an approval under the queue holds the input itself.
 */
export function codexQueueInfo(screen: string): QueueInfo | null {
  // without a background colour to draw its composer on, Codex rules it above and below: the rule is not a row of its own
  const lines = Bun.stripANSI(screen).split(/\r?\n/).map(cleanLine).filter((line) => line && !isDivider(line));
  const header = findLastIndex(lines, (line) => CODEX_QUEUE_HEADER_RE.test(line));
  // the queue sits right above the main prompt and its status line
  if (header < 0 || lines.length - header > 16) return null;
  if (lines.slice(header).some((line) => /^↳\s/.test(line) || /Messages to be submitted/i.test(line) || CODEX_ASYNC_ASK_HINT_RE.test(line))) return null;
  const at = lines.findIndex((line, index) => index > header && index <= header + 7 && CODEX_QUEUE_COUNT_RE.test(line));
  // (the main prompt, not a numbered menu row the parser did not recognise; Codex 0.164 draws
  // the main prompt as » at Ultra reasoning effort, numbered menu rows keep ›)
  if (at < 0 || !/\bto answer$/i.test(lines[at + 1] ?? "") || !/^[›»]\s(?!\d+\.)/.test(lines[at + 2] ?? "")) return null;
  const openKey = queueOpenKey(lines[at + 1]!);
  return { count: Number(lines[at]!.match(CODEX_QUEUE_COUNT_RE)![1]), openKey };
}

export function queuedQuestionCount(screen: string): number {
  return codexQueueInfo(screen)?.count ?? 0;
}

export interface QueueFront { question: string; options: string[] }

interface QueueSource {
  path: string;
  thread: string;
  cwd: string;
  home: string | undefined;
}

export const queueSources = new WeakMap<ParsedPrompt, QueueSource & QueueInfo & { key: string; latest: string }>();

/**
 * The collapsed queue shows only a count: the card takes its first question from the
 * rollout, the newest `count` unanswered ones (a skipped question leaves no record).
 */
export function codexQueuedPrompt(screen: string, unanswered: QueuedQuestion[], front: QueueFront | null = null, source?: QueueSource): InteractivePrompt | null {
  const info = codexQueueInfo(screen);
  if (!info || info.count === 0) return null;
  const { count } = info;
  const waiting = unanswered.slice(-count);
  const first = (front !== null ? [...unanswered].reverse().find((question) => sameText(front.question, question.title)
    && question.options.length === front.options.length && question.options.every((option, index) => sameText(front.options[index]!, option))) : undefined)
    ?? waiting[0];
  if (!first || waiting.length !== count || !first.title.trim()) return null;
  if (source && first.key.startsWith(":")) return null;
  // A fresh read at answer time must not give an old card a different shortcut.
  const queued = finishPrompt("codex", {
    kind: "question", title: count > 1 ? own("Question {n} of {total}", { n: 1, total: count }) : own("Question"), question: normalizeText(first.title), body: null,
    options: first.options.map((label) => ({ label, description: null })),
    multi_select: false, custom_option_index: first.options.length, queued: "collapsed",
  }, {
    responder: "codex-queued-question", menuLabels: first.options.length ? [...first.options, "Other"] : [],
    selectedIndex: 0, checkedOptionIndices: [], customMenuIndex: first.options.length, rejectWithEscapeIndex: null,
  }, { call: JSON.stringify([source?.thread, source?.path, first.key, info.openKey]) });
  if (source) queueSources.set(queued, { ...source, ...info, key: first.key, latest: unanswered.at(-1)!.key });
  return publicPrompt(queued);
}
