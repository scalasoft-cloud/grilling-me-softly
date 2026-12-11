// A stateless MCP server over plain HTTP (JSON-RPC, no event stream, no session), served by the
// viewer at /mcp. It offers one tool, post_round: Claude posts a whole round of questions, the
// presenter answers it on the page, and the answers reach Claude with the presenter's next prompt
// (src/hook.ts). Register it with Claude Code, for example in .mcp.json:
//   { "mcpServers": { "grilling-me-softly": { "type": "http", "url": "http://127.0.0.1:4777/mcp" } } }
// When the viewer isn't running, Claude Code can't reach the server, the tool isn't there, and
// Claude asks as text, as the grilling skill describes.

import { ROUND_TOOL } from "./transcript.ts";

export type RoundOutcome = {
  ok: true;
  first: string;
  last: string;
  // answered: the presenter sent answers; terminal: they'll answer in the terminal;
  // cancelled / timeout: the call ended before they sent anything; cleared: /clear ran.
  status: "answered" | "terminal" | "cancelled" | "timeout" | "cleared";
  answered: { header?: string; question: string; answer: string }[];
  open: string[];
};

// toolUseId: Claude Code sends the call's id in _meta ("claudecode/toolUseId"); the ask hook
// reports the same id with the session, so the viewer can match the two exactly.
export type PostRound = (args: unknown, toolUseId?: string) => Promise<RoundOutcome | { ok: false; reason: string }>;

function roundText(o: RoundOutcome): string {
  const range = o.first === o.last ? o.first : `${o.first}–${o.last}`;
  const numbering = `The page numbers questions across the whole session (this round is ${range}); use these numbers whenever you refer to them.`;
  if (o.status === "answered") {
    return [
      `The presenter answered round ${range} on the page. These are the presenter's answers; "Yes" accepts your recommendation, and a name in brackets says which colleague suggested an answer:`,
      ...o.answered.map((a) => `- ${a.header ?? ""} ${JSON.stringify(a.question)}: ${JSON.stringify(a.answer)}`),
      o.open.length ? `Still open: ${o.open.join(", ")}.` : "",
      numbering,
      `Continue with these answers. Ask your next round with ${ROUND_TOOL} again.`,
    ]
      .filter(Boolean)
      .join("\n");
  }
  const later =
    o.status === "terminal"
      ? "The presenter chose to answer in the terminal."
      : o.status === "cleared"
        ? "The session was cleared."
        : "The presenter hasn't answered yet; their answers arrive with their next message.";
  return `Round ${range} is on the presenter's page. ${later} ${numbering} End your turn now with one short line; don't repeat the questions.`;
}

const SERVER_INFO = { name: "grilling-me-softly", version: "1.0.0" };

const INSTRUCTIONS = [
  "A grilling-me-softly viewer is running: colleagues follow this Claude Code session in a browser, and the presenter answers questions on that page.",
  `When you ask the user a round of questions (for example in a grilling session), call ${ROUND_TOOL} with the whole round instead of writing the questions in your reply. This replaces the text format the grilling skill describes; keep its content: one entry per question, its explanation in body, your recommended answer in recommended.`,
  "Don't number the questions yourself: the page numbers them across the whole session, and the tool's result tells you the numbers it used.",
  `${ROUND_TOOL} waits until the presenter answers on the page and returns the answers; continue with them. Don't repeat the questions in your reply. A long wait may move the call to the background: then say in one short line that the round is on the page and end your turn; you'll be notified with the answers, so don't ask again or post the round twice. If it returns without answers, end your turn with one short line: the answers then arrive with the user's next message.`,
  `If ${ROUND_TOOL} returns an error, ask the round in your reply as usual.`,
].join("\n");

const TOOL = {
  name: ROUND_TOOL,
  title: "Post a round of questions to the grilling-me-softly page",
  description:
    "Show a round of questions on the grilling-me-softly page, where colleagues vote and the presenter answers. Use it instead of writing the questions in your reply. Any number of questions and options.",
  inputSchema: {
    type: "object",
    properties: {
      questions: {
        type: "array",
        minItems: 1,
        maxItems: 30,
        description: "The round, in the order to answer it.",
        items: {
          type: "object",
          properties: {
            question: { type: "string", description: "The question itself, one sentence, without a number. Word it so that \"yes\" accepts your recommendation." },
            body: { type: "string", description: "Why it matters: context, trade-offs, what depends on it. Plain text, may span paragraphs." },
            options: {
              type: "array",
              description:
                "The choices, when the question has distinct ones. Leave out for open questions. The page letters them (a), (b), (c) in this order; refer to them by those letters, also in recommended.",
              items: {
                type: "object",
                properties: { label: { type: "string", description: "Short name of the choice" }, description: { type: "string" } },
                required: ["label"],
              },
            },
            multiSelect: { type: "boolean", description: "True when several options can be chosen together." },
            recommended: { type: "string", description: "Your recommended answer and why." },
          },
          required: ["question"],
        },
      },
    },
    required: ["questions"],
  },
};

type JsonRpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: any };

function result(id: JsonRpc["id"], value: unknown) {
  return { jsonrpc: "2.0", id, result: value };
}

function error(id: JsonRpc["id"], code: number, message: string) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

async function handleOne(msg: JsonRpc, postRound: PostRound) {
  // Notifications (no id) get no answer.
  const isNotification = msg.id === undefined;
  switch (msg.method) {
    case "initialize":
      return result(msg.id, {
        protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    case "ping":
      return result(msg.id, {});
    case "tools/list":
      return result(msg.id, { tools: [TOOL] });
    case "tools/call": {
      if (msg.params?.name !== ROUND_TOOL) return error(msg.id, -32602, `Unknown tool: ${msg.params?.name}`);
      const toolUseId = msg.params?._meta?.["claudecode/toolUseId"];
      const outcome = await postRound(msg.params?.arguments, typeof toolUseId === "string" ? toolUseId : undefined);
      const text = outcome.ok ? roundText(outcome) : `The round was not posted: ${outcome.reason} Ask the questions in your reply as usual.`;
      return result(msg.id, { content: [{ type: "text", text }], isError: !outcome.ok });
    }
    default:
      return isNotification ? undefined : error(msg.id, -32601, `Method not found: ${msg.method}`);
  }
}

// Returns the response body, or undefined when the request held only notifications (HTTP 202).
export async function handleMcp(body: unknown, postRound: PostRound): Promise<unknown | undefined> {
  if (Array.isArray(body)) {
    const replies = (await Promise.all(body.map((m) => handleOne(m, postRound)))).filter(Boolean);
    return replies.length ? replies : undefined;
  }
  if (!body || typeof body !== "object") return error(null, -32700, "Parse error");
  return handleOne(body as JsonRpc, postRound);
}
