// Turns Claude Code transcript lines (~/.claude/projects/<project>/<session>.jsonl)
// into what the audience may see: prompts, Claude's text replies, and the
// questions Claude asks - through AskUserQuestion, or as text in the grilling skill's
// format - with their answers. Everything else - tool calls,
// tool output, file contents, thinking, skill bodies, system reminders - is dropped.
// The transcript format is not a documented interface; if Claude Code changes it,
// this is the one place to fix.

export interface Option {
  label: string;
  description?: string;
  letter?: string; // rounds: (a), (b), ... in Claude's order, as Claude refers to them
}

export interface Question {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: Option[];
  body?: string; // text questions: the explanation under the title
  recommended?: string; // text questions: Claude's recommended answer
  recommendedLetter?: string; // the option the recommendation names, if it names one
}

// Where a question came from: Claude Code's AskUserQuestion dialog ("tool"), a round written
// as text ("text"), or a round Claude posted to the viewer with the post_round tool ("round").
export type QuestionSource = "tool" | "text" | "round";

export type ViewEvent =
  | { kind: "user"; id: string; at: string; text: string }
  | { kind: "assistant"; id: string; at: string; text: string }
  | { kind: "question"; id: string; at: string; questions: Question[]; source?: QuestionSource }
  | { kind: "answered"; id: string; at: string; answers: Record<string, string> };

// Wrapped blocks Claude Code puts into user messages that must never be shown:
// they carry CLAUDE.md, memory, account details, shell output and pasted text.
const HIDDEN_TAGS = [
  "system-reminder",
  "local-command-caveat",
  "local-command-stdout",
  "local-command-stderr",
  "command-message",
  "bash-input",
  "bash-stdout",
  "bash-stderr",
  "user-prompt-submit-hook",
  "pasted_content",
  "task-notification",
];

const hiddenPattern = new RegExp(`<(${HIDDEN_TAGS.join("|")})(\\s[^>]*)?>[\\s\\S]*?</\\1>`, "g");

export function cleanUserText(raw: string): string {
  let text = raw;
  // "/grilling some args" is typed as <command-name>/grilling</command-name><command-args>some args</command-args>
  const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(text)?.[1]?.trim();
  if (name) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim() ?? "";
    text = text.replace(/<command-(name|args)>[\s\S]*?<\/command-\1>/g, "");
    text = `${name.startsWith("/") ? name : `/${name}`} ${args}`.trim() + "\n" + text;
  }
  text = text.replace(hiddenPattern, "");
  // A tag left unclosed (for example a truncated reminder) hides everything after it.
  const open = new RegExp(`<(${HIDDEN_TAGS.join("|")})(\\s[^>]*)?>`).exec(text);
  if (open) text = text.slice(0, open.index);
  return text.trim();
}

function str(value: unknown, max = 2000): string {
  return typeof value === "string" ? value.slice(0, max) : "";
}

// The grilling skill words every question so that "yes" accepts Claude's recommendation, and
// that's often the answer. So a question with a recommendation gets "Yes" as its first option,
// and the presenter's page starts with it selected.
export const YES = "Yes";

// Letters the options (a), (b), ... in Claude's order, finds the one the recommendation names
// ("(b) first, ..." or "Shared budget, because ..."), and puts Yes in front, saying what it accepts.
// Yes takes no letter, so the letters stay the ones Claude uses.
function withYes(options: Option[], recommended: string | undefined): string | undefined {
  options.forEach((o, i) => (o.letter = String.fromCharCode(97 + i)));
  let pick: Option | undefined;
  if (recommended) {
    const byLetter = /^\W*\(?([a-h])\)/i.exec(recommended)?.[1]?.toLowerCase();
    const plain = recommended.replace(/^\W*(yes\W+)?/i, "").toLowerCase();
    pick = options.find((o) => o.letter === byLetter) ?? options.find((o) => o.label && plain.startsWith(o.label.toLowerCase()));
  }
  if (recommended && !options.some((o) => o.label.toLowerCase() === YES.toLowerCase())) {
    const what = pick ? `: (${pick.letter}) ${pick.label}` : "";
    options.unshift({ label: YES, description: `Accept Claude's recommendation${what}` });
  }
  return pick?.letter;
}

// ---------- rounds posted with the post_round tool ----------
// The viewer serves post_round over MCP (src/mcp.ts). Claude Code names it mcp__<server>__post_round,
// after whatever name it was registered under.
export const ROUND_TOOL = "post_round";

export function isRoundTool(name: unknown): boolean {
  return typeof name === "string" && name.startsWith("mcp__") && name.endsWith(`__${ROUND_TOOL}`);
}

export function toRoundQuestions(input: unknown): Question[] {
  const list = (input as { questions?: unknown })?.questions;
  if (!Array.isArray(list)) return [];
  return list.slice(0, 30).map((q: any, i: number) => {
    const options: Option[] = Array.isArray(q?.options)
      ? q.options.slice(0, 12).map((o: unknown) =>
          typeof o === "string" ? { label: o.slice(0, 200) } : { label: str((o as Option)?.label, 200), description: str((o as Option)?.description, 500) || undefined },
        )
      : [];
    const recommended = str(q?.recommended, 1000) || undefined;
    const recommendedLetter = withYes(options, recommended);
    return {
      recommendedLetter,
      question: str(q?.question ?? q?.title, 2000),
      header: `Q${i + 1}`,
      multiSelect: q?.multiSelect === true,
      options,
      body: str(q?.body, 4000) || undefined,
      recommended,
    };
  });
}

export function toQuestions(input: unknown): Question[] {
  const list = (input as { questions?: unknown })?.questions;
  if (!Array.isArray(list)) return [];
  return list.map((q) => ({
    question: str(q?.question),
    header: str(q?.header, 40) || undefined,
    multiSelect: q?.multiSelect === true,
    options: Array.isArray(q?.options)
      ? q.options.map((o: unknown) => ({
          label: str((o as Option)?.label, 200),
          description: str((o as Option)?.description, 500) || undefined,
        }))
      : [],
  }));
}

// ---------- questions asked as text ----------
// The grilling skill asks each round as text:
//   ❓ **Q1** - **What is the fika for?**: Every other choice depends on this one.
//   - (a) **Connection.** People get to know each other ...
//   ➡️ (a) Connection, because ...
//   ---
// Ad-hoc rounds look like "**Q1. Is 91 prime?**" followed by "A) Prime  B) Not prime".

const SKILL_START = /^\s*❓\s*\*\*Q(\d+)\*\*\s*[-–—:]?\s*(.*)$/;
const PLAIN_START = /^\s*\*\*Q(\d+)[.:)]\s*(.+?)\*\*\s*:?\s*(.*)$/;
const OPTION = /^\s*(?:[-*]\s*)?\(?([a-hA-H])\)\s+(.+)$/;
const INLINE_OPTIONS = /(?:^|\s)\(?([A-Ha-h])\)\s+(.+?)(?=\s{2,}\(?[A-Ha-h]\)\s|$)/g;
const RECOMMENDED = /^\s*(?:➡️|➡|→)\s*(.+)$/;

function stripBold(text: string): string {
  return text.replace(/\*\*(.+?)\*\*/g, "$1").trim();
}

function toOption(text: string): Option {
  // "**Connection.** People get to know ..." -> label "Connection", the rest as description
  const bold = /^\*\*(.+?)\*\*[:.]?\s*(.*)$/.exec(text.trim());
  if (bold) {
    return { label: bold[1].replace(/[.:]$/, "").trim().slice(0, 200), description: stripBold(bold[2]).slice(0, 500) || undefined };
  }
  return { label: stripBold(text).slice(0, 200) };
}

function parseQuestionBlock(title: string, rest: string[]): Question {
  const options: Option[] = [];
  const body: string[] = [];
  let recommended: string | undefined;
  for (const line of rest) {
    if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) continue;
    const rec = RECOMMENDED.exec(line);
    if (rec) {
      recommended = stripBold(rec[1]).slice(0, 1000);
      continue;
    }
    const inline = [...line.matchAll(INLINE_OPTIONS)];
    if (inline.length >= 2) {
      for (const m of inline) options.push(toOption(m[2]));
      continue;
    }
    const opt = OPTION.exec(line);
    if (opt) {
      options.push(toOption(opt[2]));
      continue;
    }
    body.push(line);
  }
  // "**What is the fika for?**: Every other choice ..." -> title and first body line
  const titled = /^\*\*(.+?)\*\*\s*:?\s*(.*)$/.exec(title.trim());
  const question = stripBold(titled ? titled[1] : title).slice(0, 2000);
  if (titled?.[2]) body.unshift(titled[2]);
  const bodyText = stripBold(body.join("\n")).replace(/\n{3,}/g, "\n\n").trim();
  // The grilling skill words each question so that "yes" accepts the recommendation.
  const recommendedLetter = withYes(options, recommended);
  return { question, multiSelect: false, options, body: bodyText.slice(0, 4000) || undefined, recommended, recommendedLetter };
}

// Splits a reply into the text before the first question and the questions of the round.
export function parseTextQuestions(text: string): { intro: string; questions: Question[] } | undefined {
  const lines = text.split("\n");
  const starts: { index: number; n: string; title: string }[] = [];
  lines.forEach((line, index) => {
    const skill = SKILL_START.exec(line);
    if (skill) return starts.push({ index, n: skill[1], title: skill[2] });
    const plain = PLAIN_START.exec(line);
    if (plain) starts.push({ index, n: plain[1], title: `**${plain[2]}**${plain[3] ? `: ${plain[3]}` : ""}` });
  });
  if (!starts.length) return undefined;
  const questions = starts.map((start, i) => {
    const end = i + 1 < starts.length ? starts[i + 1].index : lines.length;
    const q = parseQuestionBlock(start.title, lines.slice(start.index + 1, end));
    return { ...q, header: `Q${start.n}` };
  });
  const intro = lines
    .slice(0, starts[0].index)
    .join("\n")
    .replace(/\n\s*(---+)\s*$/, "")
    .trim();
  return { intro, questions };
}

export function parseLine(line: string): ViewEvent[] {
  let entry: any;
  try {
    entry = JSON.parse(line);
  } catch {
    return [];
  }
  if (!entry || (entry.type !== "user" && entry.type !== "assistant")) return [];
  // Subagent turns, skill bodies, compaction summaries: not part of the conversation people watch.
  if (entry.isSidechain || entry.isMeta || entry.isCompactSummary || entry.isVisibleInTranscriptOnly) return [];

  const at = str(entry.timestamp, 40);
  const base = str(entry.uuid, 80) || at;
  const content = entry.message?.content;
  const events: ViewEvent[] = [];

  if (entry.type === "user") {
    if (typeof content === "string") {
      const text = cleanUserText(content);
      if (text) events.push({ kind: "user", id: base, at, text });
      return events;
    }
    if (!Array.isArray(content)) return events;
    content.forEach((block: any, i: number) => {
      if (block?.type === "text") {
        const text = cleanUserText(str(block.text, 20000));
        if (text) events.push({ kind: "user", id: `${base}:${i}`, at, text });
      } else if (block?.type === "tool_result") {
        const answers = entry.toolUseResult?.answers;
        if (answers && typeof answers === "object" && typeof block.tool_use_id === "string") {
          const clean: Record<string, string> = {};
          for (const [q, a] of Object.entries(answers)) clean[str(q)] = str(a);
          events.push({ kind: "answered", id: block.tool_use_id, at, answers: clean });
        }
        // Any other tool result (file contents, command output) is never shown.
      }
    });
    return events;
  }

  if (!Array.isArray(content)) return events;
  content.forEach((block: any, i: number) => {
    if (block?.type === "text") {
      const text = str(block.text, 50000).trim();
      const round = parseTextQuestions(text);
      if (round) {
        if (round.intro) events.push({ kind: "assistant", id: `${base}:${i}`, at, text: round.intro });
        events.push({ kind: "question", id: `${base}:${i}:q`, at, questions: round.questions, source: "text" });
      } else if (text) events.push({ kind: "assistant", id: `${base}:${i}`, at, text });
    } else if (block?.type === "tool_use" && block.name === "AskUserQuestion" && typeof block.id === "string") {
      const questions = toQuestions(block.input);
      if (questions.length) events.push({ kind: "question", id: block.id, at, questions, source: "tool" });
    } else if (block?.type === "tool_use" && isRoundTool(block.name) && typeof block.id === "string") {
      const questions = toRoundQuestions(block.input);
      if (questions.length) events.push({ kind: "question", id: block.id, at, questions, source: "round" });
    }
    // Other tool calls and thinking are never shown.
  });
  return events;
}
