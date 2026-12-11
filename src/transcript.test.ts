import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLine } from "./transcript.ts";

const line = (entry: object) => JSON.stringify({ uuid: "u1", timestamp: "2026-12-09T10:00:00Z", ...entry });

test("shows a typed prompt without its system reminders", () => {
  const events = parseLine(
    line({
      type: "user",
      message: { content: "<system-reminder>email: someone@example.com</system-reminder>How should we model refunds?" },
    }),
  );
  assert.deepEqual(
    events.map((e) => e.kind === "user" && e.text),
    ["How should we model refunds?"],
  );
});

test("hides everything after an unclosed reminder", () => {
  const events = parseLine(line({ type: "user", message: { content: "Hello <system-reminder>secret" } }));
  assert.equal(events[0].kind === "user" && events[0].text, "Hello");
});

test("renders a slash command and drops its caveat", () => {
  const events = parseLine(
    line({
      type: "user",
      message: {
        content:
          "<local-command-caveat>x</local-command-caveat><command-name>/grilling</command-name><command-message>grilling</command-message><command-args>the refund model</command-args>",
      },
    }),
  );
  assert.equal(events[0].kind === "user" && events[0].text, "/grilling the refund model");
});

test("skips skill bodies, subagent turns and shell commands", () => {
  assert.deepEqual(parseLine(line({ type: "user", isMeta: true, message: { content: [{ type: "text", text: "skill body" }] } })), []);
  assert.deepEqual(parseLine(line({ type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "sub" }] } })), []);
  assert.deepEqual(parseLine(line({ type: "user", message: { content: "<bash-input>cat .env</bash-input>" } })), []);
});

test("shows assistant text but no tool calls, tool output or thinking", () => {
  const events = parseLine(
    line({
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "hmm" },
          { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/x/.env" } },
          { type: "text", text: "Here is my question." },
        ],
      },
    }),
  );
  assert.deepEqual(events.map((e) => e.kind), ["assistant"]);
  assert.deepEqual(
    parseLine(line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "SECRET=1" }] } })),
    [],
  );
});

test("turns AskUserQuestion into a question and its answer", () => {
  const [question] = parseLine(
    line({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "toolu_1",
            name: "AskUserQuestion",
            input: {
              questions: [
                { question: "Which key?", header: "Jira key", multiSelect: false, options: [{ label: "A", description: "first" }, { label: "B" }] },
              ],
            },
          },
        ],
      },
    }),
  );
  assert.equal(question.kind, "question");
  assert.equal(question.id, "toolu_1");
  assert.equal(question.kind === "question" && question.questions[0].options[1].label, "B");

  const [answered] = parseLine(
    line({
      type: "user",
      toolUseResult: { answers: { "Which key?": "B" } },
      message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "The user answered ..." }] },
    }),
  );
  assert.deepEqual(answered, { kind: "answered", id: "toolu_1", at: "2026-12-09T10:00:00Z", answers: { "Which key?": "B" } });
});

test("ignores bookkeeping entries and broken lines", () => {
  assert.deepEqual(parseLine(line({ type: "file-history-snapshot" })), []);
  assert.deepEqual(parseLine("{not json"), []);
});

test("turns a grilling-skill round into question cards", () => {
  const text = [
    "The repo is the grilling-me-softly viewer tool. Here's round 1.",
    "",
    "❓ **Q1** - **What is the fika for?**: Every other choice depends on this one.",
    "- (a) **Connection.** People get to know each other beyond work.",
    "- (b) **A break.** A real pause from work.",
    "- (c) **Recognition.**",
    "",
    "➡️ **(a) Connection**, because the team is spread out.",
    "",
    "---",
    "",
    "❓ **Q2** - **How often?**: Weekly or monthly.",
    "",
    "➡️ Weekly, 30 minutes.",
  ].join("\n");
  const events = parseLine(line({ type: "assistant", message: { content: [{ type: "text", text }] } }));
  assert.deepEqual(events.map((e) => e.kind), ["assistant", "question"]);
  assert.equal(events[0].kind === "assistant" && events[0].text, "The repo is the grilling-me-softly viewer tool. Here's round 1.");
  const q = events[1].kind === "question" ? events[1] : assert.fail();
  assert.equal(q.source, "text");
  assert.deepEqual(q.questions[0], {
    question: "What is the fika for?",
    header: "Q1",
    multiSelect: false,
    options: [
      { label: "Yes", description: "Accept Claude's recommendation: (a) Connection" },
      { label: "Connection", description: "People get to know each other beyond work.", letter: "a" },
      { label: "A break", description: "A real pause from work.", letter: "b" },
      { label: "Recognition", description: undefined, letter: "c" },
    ],
    body: "Every other choice depends on this one.",
    recommended: "(a) Connection, because the team is spread out.",
    recommendedLetter: "a",
  });
  assert.deepEqual(q.questions[1].options, [{ label: "Yes", description: "Accept Claude's recommendation" }]);
  assert.equal(q.questions[1].recommended, "Weekly, 30 minutes.");
});

test("turns an ad-hoc numbered list with inline options into question cards", () => {
  const text = "Here are all 5 as text:\n\n**Q1. Is 91 prime?**\nA) Prime  B) Not prime\n\n**Q2. Is 97 prime?**\nA) Prime  B) Not prime\n\nReply like `1B 2A`.";
  const [intro, q] = parseLine(line({ type: "assistant", message: { content: [{ type: "text", text }] } }));
  assert.equal(intro.kind === "assistant" && intro.text, "Here are all 5 as text:");
  assert.ok(q.kind === "question");
  assert.deepEqual(q.questions.map((x) => [x.question, x.options.map((o) => o.label)]), [
    ["Is 91 prime?", ["Prime", "Not prime"]],
    ["Is 97 prime?", ["Prime", "Not prime"]],
  ]);
});

test("leaves ordinary replies alone", () => {
  const events = parseLine(line({ type: "assistant", message: { content: [{ type: "text", text: "Is this a question? Not a round." }] } }));
  assert.deepEqual(events.map((e) => e.kind), ["assistant"]);
});

test("turns a post_round call into one card with every question", () => {
  const input = {
    questions: Array.from({ length: 12 }, (_, i) => ({
      question: `Question ${i + 1}?`,
      body: "Why it matters.",
      options: i === 0 ? ["Weekly", { label: "Monthly", description: "An event" }] : undefined,
      recommended: i === 1 ? "Yes, keep it short." : undefined,
    })),
  };
  const [e] = parseLine(line({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_r1", name: "mcp__grilling-me-softly__post_round", input }] } }));
  assert.ok(e.kind === "question");
  assert.equal(e.source, "round");
  assert.equal(e.questions.length, 12);
  assert.deepEqual(e.questions[0].options, [{ label: "Weekly", letter: "a" }, { label: "Monthly", description: "An event", letter: "b" }]); // no recommendation, no Yes
  assert.deepEqual(e.questions[1].options, [{ label: "Yes", description: "Accept Claude's recommendation" }]);
  assert.equal(e.questions[11].header, "Q12");
});

test("finds the option Claude recommends, by letter or by name", () => {
  const round = (recommended: string) =>
    parseLine(
      line({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "t", name: "mcp__grilling-me-softly__post_round", input: { questions: [{ question: "Who brings treats?", options: [{ label: "Host brings" }, { label: "Shared budget" }], recommended }] } }] },
      }),
    )[0];
  const byLetter = round("(b) first, with (a) as a side effect.");
  assert.ok(byLetter.kind === "question");
  assert.equal(byLetter.questions[0].recommendedLetter, "b");
  assert.equal(byLetter.questions[0].options[0].description, "Accept Claude's recommendation: (b) Shared budget");
  const byName = round("Shared budget, owned by the team lead.");
  assert.ok(byName.kind === "question");
  assert.equal(byName.questions[0].recommendedLetter, "b");
  const neither = round("Whatever the team prefers.");
  assert.ok(neither.kind === "question");
  assert.equal(neither.questions[0].recommendedLetter, undefined);
  assert.equal(neither.questions[0].options[0].description, "Accept Claude's recommendation");
});
