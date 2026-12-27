const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uff00-\uffef\u3000-\u303f]/g;
const SENTENCE_BOUNDARY_CJK = /[。！？\n\r!?;]+/g;
const SENTENCE_BOUNDARY_EN = /[.!?;\n\r]+/g;
/**
 * Clause-level boundary for fine-grained secondary splitting.
 * Capturing group keeps the punctuation on the preceding clause so
 * "你好，世界" becomes "你好，" + "世界" instead of "你好" + "世界".
 */
const CLAUSE_BOUNDARY = /[，、；：——]+/g;

export function sentenceBoundaryFor(text: string): RegExp {
  const cjkMatches = text.match(CJK_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  if (text.length > 0 && cjkCount / text.length > 0.5) {
    return SENTENCE_BOUNDARY_CJK;
  }
  return SENTENCE_BOUNDARY_EN;
}

/**
 * Strip markdown, code blocks, URLs, and other non-speakable text
 * from assistant content before sending to TTS.
 *
 * Roleplay-aware: action descriptors (`*嘴角微扬*`, `*Johnny laughs*`) are
 * always stripped — they are never spoken. Parenthetical asides
 * (`（叹气）` `(sighs)`) are stripped only in `roleplay` mode. Persona
 * replies use parentheses for glosses ("npm（包管理器）") that must be kept.
 * Bold (`**word**`, `__word__`) is unwrapped as spoken emphasis.
 */
export type SpeechSanitizeMode = 'persona' | 'roleplay';

export function sanitizeForSpeech(
  text: string,
  mode: SpeechSanitizeMode = 'persona',
): string {
  let out = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\n]+`/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/[^\s]+/g, ' ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*[^*]+?\*/g, ' ')
    // Underscore italics only when the underscores sit on word boundaries —
    // otherwise identifiers like `snake_case` (underscores between word
    // chars) get their middle stripped out.
    .replace(/(^|[^\w])_[^_]+?_(?=[^\w]|$)/g, '$1 ');
  if (mode === 'roleplay') {
    out = out
      .replace(/（[^（）]*）/g, ' ')
      .replace(/\([^()]*\)/g, ' ');
  }
  return out
    .replace(/…+/g, '。')
    .replace(/([。！？])。+/g, '$1')
    .replace(/(^|\n)\s*。+/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^[\s]*[-*+]\s+/gm, '')
    .replace(/^[\s]*\d+\.\s+/gm, '')
    .replace(/^>\s*/gm, '')
    .replace(/^[-*_]{3,}\s*$/gm, '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&\w+;/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function splitSentences(text: string): { sentences: string[]; lastEnd: number } {
  const coarse: string[] = [];
  let lastEnd = 0;

  try {
    const Segmenter = (Intl as unknown as { Segmenter?: new (
      locales?: string[],
      options?: { granularity: string }
    ) => { segment(input: string): Iterable<{ segment: string; index: number }> } }).Segmenter;
    if (typeof Segmenter !== 'undefined') {
      const segmenter = new Segmenter(['zh', 'en', 'ja', 'ko'], { granularity: 'sentence' });
      for (const s of segmenter.segment(text)) {
        const sentence = text.slice(lastEnd, s.index + s.segment.length).trim();
        if (sentence) coarse.push(sentence);
        lastEnd = s.index + s.segment.length;
      }
    }
  } catch {
    // Fall through to regex fallback.
  }

  if (coarse.length === 0) {
    const boundary = sentenceBoundaryFor(text);
    const matches = [...text.matchAll(boundary)];
    for (const m of matches) {
      const end = m.index! + m[0].length;
      const sentence = text.slice(lastEnd, end).trim();
      if (sentence) coarse.push(sentence);
      lastEnd = end;
    }
  }

  // Fine-grained secondary split: break each coarse sentence on clause
  // boundaries (commas, semicolons, etc.) for faster GPT inference, but
  // keep the punctuation on the preceding clause so speech doesn't drop
  // commas / enumeration marks.
  const fine: string[] = [];
  for (const s of coarse) {
    fine.push(...splitKeepingDelimiters(s, CLAUSE_BOUNDARY));
  }

  return { sentences: fine, lastEnd };
}

/** Keep clause punctuation on the preceding fragment: "你好，世界" → ["你好，", "世界"]. */
function splitKeepingDelimiters(text: string, re: RegExp): string[] {
  const parts: string[] = [];
  let last = 0;
  const flags = re.flags.includes('g') ? re.flags : `${re.flags}g`;
  const global = new RegExp(re.source, flags);
  for (const m of text.matchAll(global)) {
    const end = (m.index ?? 0) + m[0].length;
    const chunk = text.slice(last, end).trim();
    if (chunk) parts.push(chunk);
    last = end;
  }
  const tail = text.slice(last).trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Pick the optimal GPT-SoVITS diffusion step count for a sentence.
 * Short sentences don't need many steps — the quality loss is imperceptible.
 */
export function pickSteps(text: string, userDefault: number): number {
  const len = text.trim().length;
  if (len <= 6) return 4;
  return userDefault;
}

/**
 * Merge consecutive short sentences into synthesis units just long enough
 * to amortise per-call overhead (~1-1.5s HTTP RTT + model setup) without
 * triggering GPT's super-linear time penalty on long inputs.
 *
 * Benchmark on Apple Silicon MPS (GPT-SoVITS v4, sample_steps=4):
 *   9-char avg  →  gpt ~0.5s/call,  total ~2.5s/call
 *   56-char avg →  gpt ~20s/call,   total ~30s/call
 *
 * Threshold 12 merges 2-3 tiny fragments (saves 2-3 RTTs) while keeping
 * GPT input well below the super-linear knee (~25+ chars).
 */
export function mergeShortSentences(sentences: string[]): string[] {
  if (sentences.length === 0) return [];
  const result: string[] = [];
  let buf = '';
  for (let i = 0; i < sentences.length; i++) {
    const s = sentences[i]!;
    const hasNewline = s.includes('\n');
    if (hasNewline && buf) {
      result.push(buf + s);
      buf = '';
      continue;
    }
    if (buf.length + s.length >= 12 || hasNewline) {
      result.push(buf + s);
      buf = '';
    } else {
      buf += s;
    }
  }
  if (buf) {
    result.push(buf);
  }
  return result;
}

/**
 * Walk raw streaming text and return the index up to which it is "safe to
 * sanitize and speak":
 *  - All inline markers (`*`, `**`, code backticks, `（）`, `()`, `[]`,
 *    `「」`, `『』`, `【】`, ```` ``` ````) are balanced.
 *  - The last character is sentence-end punctuation.
 *
 * Returns 0 when no safe split exists yet (caller should keep buffering).
 * We only split at sentence boundaries where all markers are balanced —
 * never at an unbalanced marker position — to avoid splitting a marker
 * pair across streaming frames (which would permanently lose content).
 */
export function findSafeSplitPoint(text: string): number {
  let star = 0;
  let backtick = 0;
  let cnParen = 0;
  let enParen = 0;
  let bracket = 0;
  let cnQuote = 0;
  let cnQuote2 = 0;
  let cnBracket = 0;
  let lastSafe = 0;
  let i = 0;

  const allBalanced = () =>
    star === 0 && backtick === 0 && cnParen === 0 && enParen === 0 &&
    bracket === 0 && cnQuote === 0 && cnQuote2 === 0 && cnBracket === 0;

  while (i < text.length) {
    if (text.startsWith('```', i)) {
      const end = text.indexOf('```', i + 3);
      if (end < 0) return lastSafe;
      i = end + 3;
      continue;
    }
    const ch = text[i]!;
    const next = text[i + 1];

    if (ch === '*' && next === '*') {
      const close = text.indexOf('**', i + 2);
      if (close < 0) return lastSafe;
      i = close + 2;
      continue;
    }

    switch (ch) {
      case '*':
        star ^= 1;
        break;
      case '`':
        backtick ^= 1;
        break;
      case '（':
        cnParen++;
        break;
      case '）':
        if (cnParen > 0) cnParen--;
        break;
      case '(':
        enParen++;
        break;
      case ')':
        if (enParen > 0) enParen--;
        break;
      case '[':
        bracket++;
        break;
      case ']':
        if (bracket > 0) bracket--;
        break;
      case '「':
        cnQuote++;
        break;
      case '」':
        if (cnQuote > 0) cnQuote--;
        break;
      case '『':
        cnQuote2++;
        break;
      case '』':
        if (cnQuote2 > 0) cnQuote2--;
        break;
      case '【':
        cnBracket++;
        break;
      case '】':
        if (cnBracket > 0) cnBracket--;
        break;
      case '.': {
        // A standalone dot at the end of a network frame might still be part
        // of a file name, version or abbreviation. Wait for the next word.
        if (allBalanced() && next === ' ' && /[A-Z]/.test(text[i + 2] ?? '')) {
          const prefix = text.slice(Math.max(0, i - 12), i);
          if (!/\b(?:[A-Za-z]|Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|Fig|No|vs|etc|\d+)$/i.test(prefix)) {
            lastSafe = i + 1;
          }
        }
        break;
      }
      case '。':
      case '！':
      case '？':
      case '!':
      case '?':
      case '…':
      case '\n':
      case '\r':
        if (allBalanced()) {
          lastSafe = i + 1;
        }
        break;
    }
    i++;
  }
  return lastSafe;
}

/**
 * State carried across consecutive `feedStream` invocations.
 *
 * This is intentionally a plain object — kept on a `ref` in the hook —
 * so the decision logic can live in a pure function that is trivial to
 * unit-test in isolation. Every field is updated by `planFeed` below.
 */
export interface FeedState {
  /** Index into the most recent `fullText` we've already committed to TTS. */
  cursor: number;
  /** Last `fullText` we've seen, used to detect divergence / new messages. */
  lastFullText: string;
  /** Last `messageId` we've seen. `undefined` means the caller did not pass one. */
  lastMessageId: string | undefined;
  /** Last `messageId` we have already FINALIZED (forceComplete). Used as the idempotence key. */
  lastFinalizedId: string | undefined;
  /** Last raw chunk we enqueued, used to skip a consecutive byte-identical chunk. */
  lastEnqueued: string;
}

export function createFeedState(): FeedState {
  return {
    cursor: 0,
    lastFullText: '',
    lastMessageId: undefined,
    lastFinalizedId: undefined,
    lastEnqueued: '',
  };
}

export type FeedAction =
  /** No-op: the caller should not touch the queue. */
  | { type: 'noop' }
  /**
   * Emit `chunkToSpeak` as the *raw* (post-cursor, pre-sanitize) text that
   * should be sent through `sanitizeForSpeech` → `splitSentences` →
   * `mergeShortSentences` → `enqueue` by the caller. The state has already
   * been updated to reflect what is being emitted.
   */
  | { type: 'emit'; chunkToSpeak: string; isWholeMode?: boolean };

/**
 * Pure-function core of the streaming feed:
 *
 *  1. If a `forceComplete` for the same `messageId` has already been
 *     finalized, return `noop` — finalize is idempotent per message.
 *  2. Detect whether the incoming text is a *new* message (by id change
 *     OR by content divergence — the message store may rewrite content
 *     on finalize, breaking the prefix invariant on which `cursor` rests).
 *  3. For `whole` mode: only emit on `forceComplete`, emit the entire
 *     `fullText`.
 *  4. Otherwise: emit the slice `[cursor, cursor+safeEnd)` where
 *     `safeEnd = forceComplete ? remaining.length : findSafeSplitPoint(remaining)`.
 *
 * The caller is responsible for actually running the sanitizer and pushing
 * the result to the playback queue.
 *
 * Returns the updated `FeedState` plus the `FeedAction` describing what the
 * caller should do. We return a *new* state object so callers can `Object.assign`
 * it back into their ref — making the function trivially testable.
 */
export function planFeed(
  state: FeedState,
  fullText: string,
  forceComplete: boolean,
  messageId: string | undefined,
  playbackMode: 'whole' | 'streaming',
): { state: FeedState; action: FeedAction } {
  if (!fullText) {
    return { state, action: { type: 'noop' } };
  }

  // Idempotent finalize: a message is finalized AT MOST ONCE.
  if (forceComplete && messageId !== undefined && state.lastFinalizedId === messageId) {
    return { state, action: { type: 'noop' } };
  }

  // New-message detection.
  const idChanged =
    messageId !== undefined
    && state.lastMessageId !== undefined
    && state.lastMessageId !== messageId;
  const contentDiverged =
    !idChanged
    && state.lastFullText.length > 0
    && state.lastFullText !== fullText
    && !fullText.startsWith(state.lastFullText);
  const isNewMessage =
    messageId !== undefined
      ? idChanged || contentDiverged
      : state.lastFullText.length > 0 && !fullText.startsWith(state.lastFullText);

  const next: FeedState = {
    cursor: state.cursor,
    lastFullText: fullText,
    lastMessageId: messageId,
    lastFinalizedId: state.lastFinalizedId,
    lastEnqueued: state.lastEnqueued,
  };

  if (isNewMessage) {
    next.cursor = 0;
    next.lastEnqueued = '';
    // A new message also clears any stale finalize lock — unless the new
    // message is *itself* the one we already finalized (paranoid guard).
    if (messageId !== undefined && state.lastFinalizedId !== messageId) {
      next.lastFinalizedId = undefined;
    }
  }

  if (playbackMode === 'whole') {
    if (!forceComplete) {
      return { state: next, action: { type: 'noop' } };
    }
    next.cursor = fullText.length;
    if (messageId !== undefined) next.lastFinalizedId = messageId;
    return {
      state: next,
      action: { type: 'emit', chunkToSpeak: fullText, isWholeMode: true },
    };
  }

  const newRaw = fullText.slice(next.cursor);
  if (!newRaw && !forceComplete) {
    return { state: next, action: { type: 'noop' } };
  }

  const safeEnd = forceComplete ? newRaw.length : findSafeSplitPoint(newRaw);
  if (safeEnd === 0) {
    if (forceComplete && messageId !== undefined) next.lastFinalizedId = messageId;
    return { state: next, action: { type: 'noop' } };
  }

  const safeChunk = newRaw.slice(0, safeEnd);
  next.cursor += safeEnd;
  if (forceComplete && messageId !== undefined) next.lastFinalizedId = messageId;
  return { state: next, action: { type: 'emit', chunkToSpeak: safeChunk } };
}

/**
 * Pure-function dedup for the enqueue path. Returns the parts that should
 * actually be pushed (omitting any that match `state.lastEnqueued`), plus
 * the new `lastEnqueued` value.
 *
 * The dedup is intentionally strict on byte-equality — we only filter
 * consecutive identical chunks, not "similar" ones. This catches the
 * pathological "speak the same sentence over and over" failure mode
 * without risking false positives.
 */
export function dedupParts(
  parts: string[],
  lastEnqueued: string,
): { kept: string[]; lastEnqueued: string } {
  const trimmed = parts.map((s) => s.trim()).filter((s) => s.length > 0);
  if (trimmed.length === 0) {
    return { kept: [], lastEnqueued };
  }
  const kept: string[] = [];
  let prev = lastEnqueued;
  for (const part of trimmed) {
    if (part === prev) continue;
    kept.push(part);
    prev = part;
  }
  return { kept, lastEnqueued: prev };
}
