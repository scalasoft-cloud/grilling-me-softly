#!/usr/bin/env node
// Grilling me softly viewer: follows one Claude Code session's transcript and serves it,
// filtered to text, to colleagues behind a secret link. They vote on the questions
// Claude asks and suggest answers; the presenter decides what goes back in.
//
//   grilling-me-softly [--help] [--project <dir>] [--session <id|path>] [--port 4777] [--ttl 180] [--tunnel] [--colab] [--title <text>]
//   --tunnel uses the named tunnel in GRILLING_ME_SOFTLY_CLOUDFLARED_TOKEN if set, else a quick tunnel.

import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { parseArgs } from "node:util";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath } from "node:url";
import { parseLine, toQuestions, toRoundQuestions, type Question, type QuestionSource, type ViewEvent } from "./transcript.ts";
import { handleMcp } from "./mcp.ts";

const usage = `Usage: grilling-me-softly [options]

Share a Claude Code grilling session with colleagues: they follow along live,
vote on Claude's questions and suggest answers; you decide what goes back in.

Options:
  --project <dir>          Repo the Claude session runs in (default: current directory)
  --session <id|path>      Follow a session that already exists (default: wait for a new one)
  --port <n>               Local port, on 127.0.0.1 only (default: 4777)
  --ttl <minutes>          Links stop working after this (default: 180)
  --tunnel                 Start cloudflared and print a public link: the named tunnel in
                           GRILLING_ME_SOFTLY_CLOUDFLARED_TOKEN if set in the
                           environment, else a quick tunnel
  --title <text>           Title shown on the page and in the browser tab (default: grilling me softly)
  --colab                  Colab mode: answer Claude's questions from the presenter page (needs the ask hook)
  -h, --help               Show this help

Stop with Ctrl-C: the tunnel closes and the links are dead.
`;

let parsed;
try {
  parsed = parseArgs({
    options: {
      help: { type: "boolean", short: "h", default: false },
      project: { type: "string", default: process.cwd() },
      session: { type: "string" },
      port: { type: "string", default: "4777" },
      ttl: { type: "string", default: "180" },
      tunnel: { type: "boolean", default: false },
      colab: { type: "boolean", default: false },
      learning: { type: "boolean", default: false }, // the old name of --colab
      title: { type: "string", default: "grilling me softly" },
    },
  });
} catch (err) {
  console.error(`${(err as Error).message}\n\n${usage}`);
  process.exit(2);
}
const { values: args } = parsed;
if (args.help) {
  console.log(usage);
  process.exit(0);
}

const port = Number(args.port);
const colab = args.colab || args.learning;
// GRILLING_ME_SOFTLY_DEBUG=1 logs what post_round matching sees: MCP requests, their headers, and rounds in the transcript.
const debug = process.env.GRILLING_ME_SOFTLY_DEBUG ? (...parts: unknown[]) => console.log("[debug]", new Date().toISOString().slice(11, 23), ...parts) : () => {};
const short = (text: string) => createHash("sha1").update(text).digest("hex").slice(0, 8);
const expiresAt = Date.now() + Number(args.ttl) * 60_000;
const token = () => randomBytes(18).toString("base64url");
const audienceToken = token();
const presenterToken = token();
const hookToken = token();

const repoDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = path.join(repoDir, "public");
const stateDir = path.join(os.homedir(), ".grilling-me-softly");
// One file per viewer, so two viewers (say a test run next to the real one) never overwrite each other.
const stateFile = path.join(stateDir, `viewer-${port}.json`);

// ---------- transcript ----------

// Claude Code keeps a project's sessions in ~/.claude/projects/<cwd with every non-alphanumeric as "-">.
const projectDir = path.join(os.homedir(), ".claude", "projects", path.resolve(args.project!).replace(/[^A-Za-z0-9]/g, "-"));

const events: ViewEvent[] = [];
const seen = new Set<string>();
const questions = new Map<string, { questions: Question[]; source?: QuestionSource; answers?: Record<string, string> }>();
let sessionId: string | undefined;

// Question numbers run across the whole session: a posted round continues after the highest
// number shown so far, including the numbers Claude wrote in text rounds. The transcript is read
// from the start, so the numbers come out the same after a viewer restart.
let highestNumber = 0;

function numberQuestions(e: ViewEvent): ViewEvent {
  if (e.kind !== "question" || e.source === "tool") return e;
  const numbered = e.source === "round" ? { ...e, questions: e.questions.map((q, i) => ({ ...q, header: `Q${highestNumber + i + 1}` })) } : e;
  for (const q of numbered.questions) {
    const n = Number(/^Q(\d+)$/.exec(q.header ?? "")?.[1]);
    if (n > highestNumber) highestNumber = n;
  }
  return numbered;
}

function addEvent(event: ViewEvent) {
  const key = `${event.kind}:${event.id}`;
  if (seen.has(key)) return;
  seen.add(key);
  const e = numberQuestions(event);
  if (e.kind === "question") {
    questions.set(e.id, { questions: e.questions, source: e.source });
    // A round asked as text: in colab mode the presenter can answer it from the page.
    // A round posted with post_round exists only on the page, so the presenter can always answer it there.
    const answerable = (e.source === "text" && colab) || e.source === "round";
    if (answerable && !decisions.has(e.id)) decisions.set(e.id, { status: "waiting", waiters: new Set() });
  }
  if (e.kind === "answered") {
    const q = questions.get(e.id);
    if (q) q.answers = e.answers;
  }
  if (e.kind === "question" && e.source === "round") debug("round in transcript", e.id, short(roundKey(e.questions)));
  events.push(e);
  // A prompt typed in the session answers the open text rounds before it.
  if (e.kind === "user") closeTextRounds(e.text, e.at);
  changed();
}

function closeTextRounds(prompt: string, at: string) {
  const open = [...questions].filter(([, q]) => (q.source === "text" || q.source === "round") && !q.answers);
  for (const [id, q] of open) {
    const answers = Object.fromEntries(q.questions.map((x) => [x.question, `in the session: ${prompt.slice(0, 300)}`]));
    settle(id, "answered", answers);
    addEvent({ kind: "answered", id, at, answers });
  }
}

let stopFollowing: (() => void) | undefined;

function follow(file: string) {
  stopFollowing?.();
  sessionId = path.basename(file, ".jsonl");
  writeState();
  console.log(`Following session ${sessionId}`);
  let offset = 0;
  let pending = "";
  let decoder = new StringDecoder("utf8");
  const poll = () => {
    let size: number;
    try {
      size = fs.statSync(file).size;
    } catch {
      return;
    }
    if (size < offset) {
      offset = 0;
      pending = "";
      decoder = new StringDecoder("utf8");
    }
    if (size === offset) return;
    const fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(size - offset);
    fs.readSync(fd, buffer, 0, buffer.length, offset);
    fs.closeSync(fd);
    offset = size;
    const lines = (pending + decoder.write(buffer)).split("\n");
    pending = lines.pop() ?? "";
    for (const l of lines) if (l.trim()) parseLine(l).forEach(addEvent);
  };
  poll();
  const pollTimer = setInterval(poll, 500);
  const clearTimer = watchForClear(file);
  stopFollowing = () => {
    clearInterval(pollTimer);
    clearInterval(clearTimer);
  };
}

// /clear in Claude Code starts a new session in a new transcript file. Its first lines say where
// it came from: {"type":"derived-from","sessions":[{"id":"<old session>","via":"clear"}]}.
// When that names the followed session, the page starts over with the new one. Other sessions
// in the same folder, and forks, are left alone.
function watchForClear(file: string) {
  const dir = path.dirname(file);
  const known = new Set(fs.readdirSync(dir));
  const firstSeen = new Map<string, number>();
  return setInterval(() => {
    for (const name of fs.readdirSync(dir)) {
      if (known.has(name) || !name.endsWith(".jsonl")) continue;
      if (!firstSeen.has(name)) firstSeen.set(name, Date.now());
      const source = derivedFrom(path.join(dir, name));
      // The entry comes within the first lines; give a new file 30 s to write it.
      if (source === undefined && Date.now() - firstSeen.get(name)! < 30_000) continue;
      known.add(name);
      if (source?.some((s) => s.via === "clear" && s.id === sessionId)) {
        console.log(`Session ${sessionId} was cleared (/clear): starting over with the new session.`);
        resetPage();
        follow(path.join(dir, name));
        return;
      }
    }
  }, 1000);
}

function derivedFrom(file: string): { id?: string; via?: string }[] | undefined {
  try {
    const fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(65_536);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    fs.closeSync(fd);
    for (const line of buffer.subarray(0, length).toString("utf8").split("\n").slice(0, 30)) {
      if (!line.includes('"derived-from"')) continue;
      const entry = JSON.parse(line);
      if (entry.type === "derived-from" && Array.isArray(entry.sessions)) return entry.sessions;
    }
  } catch {}
  return undefined;
}

// Everything on the page belongs to one session: a cleared session clears it all.
function resetPage() {
  for (const [id, d] of decisions) if (d.status === "waiting") settle(id, "terminal"); // a held dialog goes back to the terminal
  events.length = 0;
  seen.clear();
  questions.clear();
  decisions.clear();
  submissions.length = 0;
  queuedAnswers.length = 0;
  deliveredRounds.clear();
  matchedRounds.clear();
  highestNumber = 0;
  changed();
}

function resolveSession(): void {
  if (args.session) {
    const file = args.session.endsWith(".jsonl") ? path.resolve(args.session) : path.join(projectDir, `${args.session}.jsonl`);
    if (!fs.existsSync(file)) throw new Error(`No transcript at ${file}`);
    return follow(file);
  }
  // Default: wait for the next session started in this project, so the viewer never
  // shows an older session (or this one) by accident.
  const startedAt = Date.now();
  const before = new Set(fs.existsSync(projectDir) ? fs.readdirSync(projectDir) : []);
  console.log(`Waiting for a new Claude Code session in ${args.project}`);
  console.log(`  start it with:  cd ${args.project} && claude`);
  const timer = setInterval(() => {
    if (!fs.existsSync(projectDir)) return;
    const fresh = fs
      .readdirSync(projectDir)
      .filter((f) => f.endsWith(".jsonl") && !before.has(f))
      .map((f) => ({ f, t: fs.statSync(path.join(projectDir, f)).birthtimeMs }))
      .filter(({ t }) => t >= startedAt - 1000)
      .sort((a, b) => a.t - b.t);
    if (fresh.length) {
      clearInterval(timer);
      follow(path.join(projectDir, fresh[0].f));
    }
  }, 1000);
}

// ---------- audience input ----------

interface Submission {
  id: string;
  voterId: string;
  name: string;
  qid?: string; // AskUserQuestion tool_use id; none for a general comment
  qi?: number; // which question inside that call
  choices: string[]; // option labels
  text: string; // free text ("Other" answer or comment)
  at: string;
  taken: boolean; // presenter wants it sent into the session
  delivered: boolean; // the hook has passed it to Claude
}

const MAX_SUBMISSIONS = 2000;
const submissions: Submission[] = [];

function submit(body: any): string | undefined {
  const voterId = typeof body?.voterId === "string" ? body.voterId.slice(0, 64) : "";
  const name = typeof body?.name === "string" ? body.name.trim().slice(0, 40) : "";
  const text = typeof body?.text === "string" ? body.text.trim().slice(0, 500) : "";
  const choices: string[] = Array.isArray(body?.choices) ? body.choices.filter((c: unknown) => typeof c === "string") : [];
  if (!voterId || !name) return "Set your name first.";
  if (!text && !choices.length) return "Pick an option or write something.";

  if (typeof body.qid === "string") {
    const q = questions.get(body.qid);
    const qi = Number(body.qi);
    const question = q?.questions[qi];
    if (!q || !question) return "Unknown question.";
    if (q.answers) return "This question is already answered.";
    const labels = new Set(question.options.map((o) => o.label));
    if (choices.some((c) => !labels.has(c))) return "Unknown option.";
    if (!question.multiSelect && choices.length > 1) return "Pick one option.";
    const existing = submissions.find((s) => s.qid === body.qid && s.qi === qi && s.voterId === voterId);
    if (existing) {
      Object.assign(existing, { name, choices, text, at: new Date().toISOString() });
    } else {
      if (submissions.length >= MAX_SUBMISSIONS) return "Too many submissions.";
      submissions.push({ id: token(), voterId, name, qid: body.qid, qi, choices, text, at: new Date().toISOString(), taken: false, delivered: false });
    }
  } else {
    if (!text) return "Write something.";
    if (submissions.filter((s) => !s.qid && s.voterId === voterId).length >= 20) return "That's enough comments for now.";
    if (submissions.length >= MAX_SUBMISSIONS) return "Too many submissions.";
    submissions.push({ id: token(), voterId, name, choices: [], text, at: new Date().toISOString(), taken: false, delivered: false });
  }
  changed();
  return undefined;
}

// ---------- live updates ----------

const clients = new Set<http.ServerResponse>();
let scheduled = false;

function snapshot() {
  return {
    sessionId,
    colab,
    deliveredRounds: [...deliveredRounds],
    liveRounds: [...liveRoundCalls],
    waiting: [...decisions].filter(([, d]) => d.status === "waiting").map(([id]) => id),
    expiresAt,
    events,
    submissions: submissions.map(({ voterId, ...s }) => s), // voter ids stay on the server
  };
}

function changed() {
  if (scheduled) return;
  scheduled = true;
  setTimeout(() => {
    scheduled = false;
    const data = `data: ${JSON.stringify(snapshot())}\n\n`;
    for (const res of clients) res.write(data);
  }, 150);
}

setInterval(() => {
  for (const res of clients) res.write(": ping\n\n");
}, 20_000);

// ---------- hook hand-off ----------

function writeState() {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(stateFile, JSON.stringify({ port, hookToken, sessionId, colab }), { mode: 0o600 });
}

// Answers the presenter chose for text rounds, waiting for the next prompt.
const queuedAnswers: { id: string; header?: string; question: string; answer: string }[] = [];
const deliveredRounds = new Set<string>();

function takeForHook() {
  const ready = submissions.filter((s) => s.taken && !s.delivered);
  ready.forEach((s) => (s.delivered = true));
  if (ready.length) changed();
  const answers = queuedAnswers.splice(0);
  answers.forEach((a) => deliveredRounds.add(a.id));
  if (answers.length) changed();
  return {
    answers: answers.map(({ id, ...a }) => a),
    taken: ready.map((s) => {
      const q = s.qid ? questions.get(s.qid)?.questions[s.qi!]?.question : undefined;
      return { name: s.name, question: q, choices: s.choices, text: s.text };
    }),
  };
}

// ---------- colab mode ----------
// The ask hook (src/ask-hook.ts) holds Claude's AskUserQuestion call, registers it here and
// waits; the presenter picks the answer in the browser, and the hook hands it to Claude.

interface Decision {
  status: "waiting" | "answered" | "terminal";
  answers?: Record<string, string>;
  waiters: Set<http.ServerResponse>;
}

const decisions = new Map<string, Decision>();

function settle(id: string, status: "answered" | "terminal", answers?: Record<string, string>) {
  const d = decisions.get(id);
  if (!d || d.status !== "waiting") return;
  Object.assign(d, { status, answers });
  for (const res of d.waiters) json(res, 200, { status, answers });
  d.waiters.clear();
  changed();
}

interface Pick {
  choices?: unknown;
  text?: unknown;
  from?: unknown;
}

// One answer string per question, as Claude Code records them: labels joined by ", ",
// a written answer as is, and the colleague's name when it was their suggestion.
function decide(body: any): string | undefined {
  const d = decisions.get(body?.qid);
  const q = questions.get(body?.qid);
  if (!d || !q || d.status !== "waiting") return "Claude is not waiting for this question any more.";
  if (body.terminal === true) {
    settle(body.qid, "terminal");
    return undefined;
  }
  const picks: Pick[] = Array.isArray(body.picks) ? body.picks : [];
  const answers: Record<string, string> = {};
  for (const [qi, question] of q.questions.entries()) {
    const pick = picks[qi] ?? {};
    const choices = Array.isArray(pick.choices) ? pick.choices.filter((c): c is string => typeof c === "string") : [];
    const text = typeof pick.text === "string" ? pick.text.trim().slice(0, 500) : "";
    const from = typeof pick.from === "string" ? pick.from.trim().slice(0, 40) : "";
    const labels = new Set(question.options.map((o) => o.label));
    if (choices.some((c) => !labels.has(c))) return "Unknown option.";
    if (!question.multiSelect && choices.length > 1) return "Pick one option.";
    if (!choices.length && !text) {
      // A dialog needs every answer; in a round the presenter may leave questions open.
      if (q.source === "tool") return `Pick an answer for "${question.question}".`;
      continue;
    }
    // Lettered options go to Claude with their letter: "(b) Shared budget".
    const named = choices.map((c) => {
      const letter = question.options.find((o) => o.label === c)?.letter;
      return letter ? `(${letter}) ${c}` : c;
    });
    const value = named.length && text ? `${named.join(", ")} (${text})` : named.join(", ") || text;
    answers[question.question] = from ? `${value} (suggested by ${from})` : value;
  }
  if (!Object.keys(answers).length) return "Answer at least one question.";
  settle(body.qid, "answered", answers);
  addEvent({ kind: "answered", id: body.qid, at: new Date().toISOString(), answers });
  // Nothing holds a text round: its answers go in with the presenter's next prompt (src/hook.ts).
  // A waiting post_round call returns the answers itself; otherwise they wait for the next prompt.
  if (liveRoundCalls.has(body.qid)) deliveredRounds.add(body.qid);
  else if (q.source !== "tool")
    for (const question of q.questions.filter((x) => x.question in answers))
      queuedAnswers.push({ id: body.qid, header: question.header, question: question.question, answer: answers[question.question] });
  return undefined;
}

// ---------- post_round over MCP ----------
// A round counts only once the same call shows up in the transcript the viewer follows: an MCP
// request doesn't say which session sent it (Claude Code sends no session header), and a round
// from any other session must not reach the page. Claude Code writes the call to the transcript
// before it runs the tool. The two copies are matched by their question texts only, so a detail
// that differs between them (formatting, an added field) can't break the match.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const roundKey = (qs: Question[]) => qs.map((q) => q.question.trim()).join("\n");
const matchedRounds = new Set<string>();

// After the match, the call waits until the presenter sends the round from the page, and returns
// the answers as the tool's result: Claude carries on at once, nothing to type in the terminal.
// If the call ends first (Esc in the terminal, or the wait runs out), answers sent later go in
// with the presenter's next prompt instead (src/hook.ts).
const ROUND_WAIT_MS = 30 * 60_000;
const liveRoundCalls = new Set<string>(); // rounds whose post_round call is still waiting

async function waitForRound(id: string, signal: AbortSignal) {
  const deadline = Date.now() + ROUND_WAIT_MS;
  liveRoundCalls.add(id);
  changed();
  try {
    while (Date.now() < deadline && !signal.aborted) {
      const d = decisions.get(id);
      if (!d) return { status: "cleared" as const };
      if (d.status !== "waiting") return { status: d.status, answers: d.answers };
      await sleep(300);
    }
    return { status: signal.aborted ? ("cancelled" as const) : ("timeout" as const) };
  } finally {
    liveRoundCalls.delete(id);
    changed();
  }
}

async function postRound(input: unknown, signal: AbortSignal, toolUseId?: string) {
  if (!toRoundQuestions(input).length) return { ok: false as const, reason: "it had no questions." };
  if (!sessionId) return { ok: false as const, reason: "the grilling-me-softly viewer isn't following a session yet." };
  const key = roundKey(toRoundQuestions(input));
  debug("post_round call", short(key), toolUseId ?? "(no id)");
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    // Exact match by the call's id when Claude Code sends it; by question texts otherwise.
    const e = events.find(
      (x) => x.kind === "question" && x.source === "round" && !matchedRounds.has(x.id) && (toolUseId ? x.id === toolUseId : roundKey(x.questions) === key),
    );
    if (e && e.kind === "question") {
      matchedRounds.add(e.id);
      debug("post_round matched", e.id);
      const outcome = await waitForRound(e.id, signal);
      debug("post_round", e.id, outcome.status);
      return {
        ok: true as const,
        first: e.questions[0].header!,
        last: e.questions.at(-1)!.header!,
        status: outcome.status,
        answered: e.questions.filter((q) => outcome.answers && q.question in outcome.answers).map((q) => ({ header: q.header, question: q.question, answer: outcome.answers![q.question] })),
        open: e.questions.filter((q) => !outcome.answers || !(q.question in outcome.answers)).map((q) => q.header!),
      };
    }
    await sleep(200);
  }
  debug("post_round no match", short(key), JSON.stringify(input).slice(0, 300));
  return { ok: false as const, reason: "the grilling-me-softly viewer follows a different session, so it can't show this round." };
}

// Only Claude Code on this machine may call /mcp: not the tunnel (Cloudflare adds its headers and
// keeps the public host name), and not a web page that points a name of its own at 127.0.0.1.
function isLocal(req: http.IncomingMessage): boolean {
  const host = req.headers.host ?? "";
  const localHost = new RegExp(`^(127\\.0\\.0\\.1|localhost|\\[::1\\]):${port}$`).test(host);
  const viaCloudflare = Object.keys(req.headers).some((h) => h.startsWith("cf-")) || "x-forwarded-for" in req.headers;
  const fromBrowserPage = typeof req.headers.origin === "string";
  return localHost && !viaCloudflare && !fromBrowserPage;
}

// ---------- http ----------

const securityHeaders = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer", // the token is in the URL
  "Cache-Control": "no-store",
};

function send(res: http.ServerResponse, status: number, body: string | Buffer, type = "text/plain; charset=utf-8") {
  res.writeHead(status, { ...securityHeaders, "Content-Type": type });
  res.end(body);
}

function json(res: http.ServerResponse, status: number, value: unknown) {
  send(res, status, JSON.stringify(value), "application/json");
}

async function readBody(req: http.IncomingMessage, limit = 8192): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

// The page with its title (--title) filled in, escaped: the title is text, never markup.
function pageHtml() {
  const escaped = args.title!.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
  return fs.readFileSync(path.join(publicDir, "index.html"), "utf8").replaceAll("{{title}}", escaped);
}

const statics: Record<string, string> = {
  "/app.js": "text/javascript; charset=utf-8",
  "/markdown.js": "text/javascript; charset=utf-8",
  "/app.css": "text/css; charset=utf-8",
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const p = url.pathname;
  try {
    if (req.method === "GET" && statics[p]) return send(res, 200, fs.readFileSync(path.join(publicDir, p)), statics[p]);

    if (p === "/mcp") {
      if (!isLocal(req)) return send(res, 404, "Not found");
      if (req.method !== "POST") {
        res.writeHead(405, { Allow: "POST" });
        return res.end();
      }
      const body = await readBody(req, 262_144);
      debug("mcp", Array.isArray(body) ? body.map((m) => m.method).join(",") : body?.method, body?.method === "initialize" ? JSON.stringify(req.headers) : "");
      // Esc in the terminal closes the request: stop waiting for that round.
      const aborted = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) aborted.abort();
      });
      const progressToken = body?.method === "tools/call" ? body.params?._meta?.progressToken : undefined;
      if (body?.method === "tools/call") debug("tools/call _meta", JSON.stringify(body.params?._meta ?? null), "accept:", req.headers.accept);
      // A round waits for the presenter, longer than an MCP client waits for one reply (Claude Code:
      // 60 s). When the client asks for progress, answer as an event stream and report progress
      // every 15 s while waiting; a client may restart its timeout on each report.
      if (progressToken !== undefined && String(req.headers.accept ?? "").includes("text/event-stream")) {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform" });
        let beat = 0;
        const progress = setInterval(() => {
          beat++;
          const note = { jsonrpc: "2.0", method: "notifications/progress", params: { progressToken, progress: beat, message: "Waiting for the presenter's answers" } };
          res.write(`event: message\ndata: ${JSON.stringify(note)}\n\n`);
          debug("progress", beat);
        }, 15_000);
        const streamed = await handleMcp(body, (input, id) => postRound(input, aborted.signal, id));
        clearInterval(progress);
        res.write(`event: message\ndata: ${JSON.stringify(streamed)}\n\n`);
        return res.end();
      }
      const reply = await handleMcp(body, (input, id) => postRound(input, aborted.signal, id));
      if (reply === undefined) {
        res.writeHead(202);
        return res.end();
      }
      return json(res, 200, reply);
    }

    const hook = /^\/h\/([\w-]+)\/(take|ask|round|decision|release)(?:\/([\w-]+))?$/.exec(p);
    if (hook) {
      if (hook[1] !== hookToken) return send(res, 404, "Not found");
      const [, , action, id] = hook;
      if (action === "take") return json(res, 200, takeForHook());

      // The ask hook reports a post_round call from the followed session before it runs.
      if (action === "round" && req.method === "POST") {
        const body = await readBody(req, 262_144);
        const parsed = toRoundQuestions(body?.input);
        if (typeof body?.id !== "string" || !parsed.length) return json(res, 400, { error: "No round." });
        debug("round from hook", body.id, short(roundKey(parsed)));
        addEvent({ kind: "question", id: body.id, at: new Date().toISOString(), questions: parsed, source: "round" });
        return json(res, 200, { ok: true });
      }

      if (action === "ask" && req.method === "POST") {
        if (!colab) return json(res, 200, { status: "terminal" });
        const body = await readBody(req, 65536);
        if (typeof body?.id !== "string") return json(res, 400, { error: "No id." });
        const parsed = toQuestions(body.input);
        if (!parsed.length) return json(res, 200, { status: "terminal" });
        // The transcript may not have this question yet; the same id keeps it from showing twice.
        addEvent({ kind: "question", id: body.id, at: new Date().toISOString(), questions: parsed });
        if (!decisions.has(body.id)) decisions.set(body.id, { status: "waiting", waiters: new Set() });
        changed();
        return json(res, 200, { status: decisions.get(body.id)!.status });
      }

      const d = id ? decisions.get(id) : undefined;
      if (!d) return json(res, 404, { error: "Unknown question." });

      if (action === "decision" && req.method === "GET") {
        if (d.status !== "waiting") return json(res, 200, { status: d.status, answers: d.answers });
        // Long poll: answer when the presenter decides, or after 25 s so the hook asks again.
        d.waiters.add(res);
        const timer = setTimeout(() => {
          if (d.waiters.delete(res)) json(res, 200, { status: "waiting" });
        }, 25_000);
        req.on("close", () => {
          clearTimeout(timer);
          d.waiters.delete(res);
        });
        return;
      }

      if (action === "release" && req.method === "POST") {
        settle(id!, "terminal");
        return json(res, 200, { ok: true });
      }
      return send(res, 404, "Not found");
    }

    const m = /^\/([ap])\/([\w-]+)(\/[a-z]+)?\/?$/.exec(p);
    const role = m?.[1] === "p" && m[2] === presenterToken ? "presenter" : m?.[1] === "a" && m[2] === audienceToken ? "audience" : undefined;
    if (!m || !role) return send(res, 404, "Not found");
    if (Date.now() > expiresAt) return send(res, 410, "This session link has expired.");
    const action = m[3] ?? "";

    if (req.method === "GET" && action === "") return send(res, 200, pageHtml(), "text/html; charset=utf-8");

    if (req.method === "GET" && action === "/events") {
      // no-transform and X-Accel-Buffering stop proxies (the Cloudflare tunnel) from compressing
      // or holding the stream; the padding pushes the first bytes past any small buffer.
      res.writeHead(200, {
        ...securityHeaders,
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-store, no-transform",
        "X-Accel-Buffering": "no",
        Connection: "keep-alive",
      });
      res.write(`: ${" ".repeat(2048)}\n\n`);
      res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }

    // Fallback for when the live stream doesn't get through: the page asks every 2 s.
    if (req.method === "GET" && action === "/state") return json(res, 200, snapshot());

    if (req.method === "POST" && action === "/submit") {
      const error = submit(await readBody(req));
      return error ? json(res, 400, { error }) : json(res, 200, { ok: true });
    }

    if (req.method === "POST" && action === "/decide" && role === "presenter") {
      const error = decide(await readBody(req));
      return error ? json(res, 400, { error }) : json(res, 200, { ok: true });
    }

    if (req.method === "POST" && action === "/take" && role === "presenter") {
      const body = await readBody(req);
      const s = submissions.find((x) => x.id === body?.id);
      if (!s) return json(res, 404, { error: "Unknown submission." });
      if (!s.delivered) s.taken = body?.taken === true;
      changed();
      return json(res, 200, { ok: true });
    }

    return send(res, 404, "Not found");
  } catch {
    if (!res.headersSent) send(res, 400, "Bad request");
  }
});

// ---------- start ----------

let tunnel: ChildProcess | undefined;

function shutdown() {
  tunnel?.kill();
  try {
    fs.rmSync(stateFile);
  } catch {}
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

server.listen(port, "127.0.0.1", () => {
  writeState();
  const local = `http://127.0.0.1:${port}`;
  console.log(`\nPresenter (keep to yourself): ${local}/p/${presenterToken}`);
  console.log(`Audience, local:              ${local}/a/${audienceToken}`);
  console.log(`Links expire at ${new Date(expiresAt).toLocaleTimeString()}.`);
  console.log(colab ? "Colab mode: you answer Claude's questions from the presenter page.\n" : "");

  if (args.tunnel) startTunnel(local);
  resolveSession();
});

// With GRILLING_ME_SOFTLY_CLOUDFLARED_TOKEN set, --tunnel runs that named tunnel (your own domain);
// without it, a quick tunnel on trycloudflare.com.
function startTunnel(local: string) {
  const tunnelToken = process.env.GRILLING_ME_SOFTLY_CLOUDFLARED_TOKEN;
  // The token goes in through the environment, not the command line, where `ps` would show it.
  tunnel = tunnelToken
    ? spawn("cloudflared", ["tunnel", "--no-autoupdate", "run"], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, TUNNEL_TOKEN: tunnelToken } })
    : spawn("cloudflared", ["tunnel", "--no-autoupdate", "--url", local], { stdio: ["ignore", "ignore", "pipe"] });

  let printed = false;
  let configSeen = false;
  let partial = "";
  const decoder = new StringDecoder("utf8");
  tunnel.stderr!.on("data", (chunk: Buffer) => {
    const lines = (partial + decoder.write(chunk)).split("\n");
    partial = lines.pop()!;
    for (const line of lines) {
      if (printed) return;
      configSeen ||= line.includes("Updated to new configuration");
      const found = tunnelToken ? namedTunnelHost(line, local) : /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(line)?.[0];
      if (found) {
        printed = true;
        console.log(`Audience, share this:         ${found}/a/${audienceToken}\n`);
      }
    }
  });
  if (tunnelToken) {
    setTimeout(() => {
      if (!printed && !configSeen)
        console.log(`The tunnel got no routing from Cloudflare yet. Check that it has a public hostname for ${local} in the Cloudflare dashboard (Networks → Tunnels → your tunnel → Public hostnames).`);
    }, 20_000).unref();
  }
  tunnel.on("exit", (code) => console.log(`cloudflared exited (${code}); the shared link no longer works.`));
}

// A token-run tunnel takes its routing from the Cloudflare dashboard and logs it once connected:
//   INF Updated to new configuration config="{\"ingress\":[{\"hostname\":\"x.example.com\",\"service\":\"http://127.0.0.1:4777\"},…]}"
// Returns https://<hostname> of the rule that sends traffic to this viewer's port.
function namedTunnelHost(line: string, local: string): string | undefined {
  const quoted = /Updated to new configuration config="((?:[^"\\]|\\.)*)"/.exec(line)?.[1];
  if (!quoted) return;
  let ingress: { hostname?: string; service?: string }[];
  try {
    ingress = JSON.parse(JSON.parse(`"${quoted}"`)).ingress ?? [];
  } catch {
    return;
  }
  const isLocalService = (service = "") => {
    try {
      const url = new URL(service);
      return /^https?:$/.test(url.protocol) && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) && url.port === String(port);
    } catch {
      return false;
    }
  };
  const rule = ingress.find((r) => r.hostname && !r.hostname.includes("*") && isLocalService(r.service));
  if (rule) return `https://${rule.hostname}`;
  const routes = ingress.filter((r) => r.hostname).map((r) => `${r.hostname} → ${r.service}`);
  console.log(`The tunnel routes ${routes.join(", ") || "no hostnames"}, none of them to ${local}. Fix the public hostname in the Cloudflare dashboard.`);
}
