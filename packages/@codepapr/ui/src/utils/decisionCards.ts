import type { QuestionData, QuestionOption } from '@codepapr/types';

export interface ParsedDecisionCards {
  questions: QuestionData[];
  remainderContent: string;
}

interface JsonQuestionOption {
  id?: string;
  label?: string;
  description?: string;
}

interface JsonDecisionCard {
  id?: string;
  heading?: string;
  question?: string;
  options?: Array<JsonQuestionOption | string>;
  note?: string;
  multiple?: boolean;
}

const DECISION_HEADING_PATTERNS = [
  /^待确认选项/,
  /^待確認選項/,
  /^decision(?:\s+options?|\s+point)?\b/i,
];

function matchesAnyPattern(value: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(value));
}

function parseDecisionHeading(heading: string): string | null {
  if (!matchesAnyPattern(heading, DECISION_HEADING_PATTERNS)) {
    return null;
  }

  const parts = heading.split(/[|｜]/).map((part) => part.trim()).filter(Boolean);
  if (parts.length >= 2) {
    return parts[1] ?? heading.trim();
  }

  return heading
    .replace(DECISION_HEADING_PATTERNS[0], '')
    .replace(DECISION_HEADING_PATTERNS[1], '')
    .replace(DECISION_HEADING_PATTERNS[2], '')
    .replace(/^[:：-]\s*/, '')
    .trim();
}

function extractJsonObject(content: string): string | null {
  // Inline JSON and examples embedded in an explanation are part of the plan.
  const text = content.trim();
  if (text.startsWith('{') && text.endsWith('}')) return text;
  if (!text.startsWith('```')) return null;
  return text.match(/^```(?:json)?\s*(\{[\s\S]*\})\s*```$/i)?.[1] ?? null;
}

function* markdownLines(content: string) {
  let fence = '';
  for (const match of content.matchAll(/[^\n]+/g)) {
    const raw = match[0];
    const marker = raw.match(/^ {0,3}(`{3,}|~{3,})(.*)/);
    const code = Boolean(fence || marker || /^(?: {4}|\t)/.test(raw));
    if (marker) {
      const [, run, rest] = marker;
      if (!fence) fence = run;
      else if (run.startsWith(fence) && !rest.trim()) fence = '';
    }
    yield { raw, index: match.index, code };
  }
}

function parseDecisionCardsFromJson(content: string): ParsedDecisionCards | null {
  const jsonText = extractJsonObject(content);
  if (!jsonText) {
    return null;
  }

  try {
    const parsed = JSON.parse(jsonText) as {
      decisionCards?: JsonDecisionCard[];
      remainderContent?: string;
    };
    const rawCards = Array.isArray(parsed.decisionCards) ? parsed.decisionCards : [];
    const questions: QuestionData[] = [];
    rawCards.forEach((card) => {
      const questionText = typeof card.question === 'string' ? card.question.trim() : '';
      const options = (Array.isArray(card.options) ? card.options : [])
        .map((option) => {
          if (typeof option === 'string') {
            return { label: option.trim() };
          }
          return {
            label: typeof option.label === 'string' ? option.label.trim() : '',
            description:
              typeof option.description === 'string' ? option.description.trim() : undefined,
          };
        })
        .filter((option) => option.label);

      if (!questionText || options.length === 0) {
        return;
      }

      questions.push({
        question: questionText,
        header: typeof card.heading === 'string' && card.heading.trim() ? card.heading.trim() : questionText,
        options,
        multiple: card.multiple === true,
        note: typeof card.note === 'string' && card.note.trim() ? card.note.trim() : undefined,
      });
    });

    if (questions.length === 0) {
      return null;
    }

    return {
      questions,
      remainderContent:
        typeof parsed.remainderContent === 'string' ? parsed.remainderContent.trim() : '',
    };
  } catch {
    return null;
  }
}

function parseDecisionOptions(body: string): { options: QuestionOption[]; note?: string } {
  const options: QuestionOption[] = [];
  const noteLines: string[] = [];

  for (const { raw, code } of markdownLines(body)) {
    if (code) {
      noteLines.push(raw);
      continue;
    }
    const line = raw.trim();
    if (!line) {
      continue;
    }

    const optionMatch = line.match(/^(\d+)[.、]\s*(.+)$/);
    if (optionMatch) {
      options.push({
        label: optionMatch[2]?.trim() ?? '',
      });
      continue;
    }

    const bulletMatch = line.match(/^[-*]\s*(.+)$/);
    if (bulletMatch && options.length > 0) {
      const lastOption = options[options.length - 1];
      if (lastOption) {
        lastOption.description = lastOption.description
          ? `${lastOption.description}\n${bulletMatch[1]}`
          : bulletMatch[1];
      }
      continue;
    }

    noteLines.push(line);
  }

  return {
    options,
    note: noteLines.length > 0 ? noteLines.join('\n') : undefined,
  };
}

export function parseDecisionOptionCards(content: string): ParsedDecisionCards {
  const jsonCards = parseDecisionCardsFromJson(content);
  if (jsonCards) {
    return jsonCards;
  }

  const matches: { index: number; heading: string; end: number }[] = [];
  if (content.includes('##')) {
    for (const { raw, index, code } of markdownLines(content)) {
      if (code || !/^ {0,3}##[ \t]+/.test(raw)) continue;
      matches.push({ index, heading: raw.trim().slice(2).trim(), end: index + raw.length });
    }
  }

  if (matches.length === 0) {
    return {
      questions: [],
      remainderContent: content.trim(),
    };
  }

  const questions: QuestionData[] = [];
  const remainderParts: string[] = [];

  const appendRemainder = (value: string) => {
    const trimmed = value.trim();
    if (trimmed) {
      remainderParts.push(trimmed);
    }
  };

  appendRemainder(content.slice(0, matches[0]?.index ?? 0));

  for (let index = 0; index < matches.length; index += 1) {
    const current = matches[index];
    const heading = current.heading;
    const questionText = parseDecisionHeading(heading);
    const sectionStart = current.end;
    const sectionEnd = matches[index + 1]?.index ?? content.length;
    const body = content.slice(sectionStart, sectionEnd).trimEnd();

    if (!questionText) {
      appendRemainder(content.slice(current.index, sectionEnd));
      continue;
    }

    const { options, note } = parseDecisionOptions(body);
    if (options.length === 0) {
      appendRemainder(content.slice(current.index, sectionEnd));
      continue;
    }

    questions.push({
      question: questionText,
      header: heading,
      options,
      multiple: false,
      note,
    });
  }

  return {
    questions,
    remainderContent: questions.length ? remainderParts.join('\n\n').trim() : content.trim(),
  };
}
