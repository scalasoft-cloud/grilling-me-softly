// Audience and presenter page. All transcript text goes in through textContent, never innerHTML.

const match = /^\/([ap])\/([\w-]+)/.exec(location.pathname);
const role = match[1] === "p" ? "presenter" : "audience";
const base = `/${match[1]}/${match[2]}`;

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

document.body.classList.add(role);
$("role").textContent = role === "presenter" ? "· presenter" : "";
if (role === "presenter") $("comment-hint").textContent = "Take what should go to Claude: the hook adds it to your next prompt.";

// Name and voter id stay in the browser. The tool was called fika-grilling, then social-grilling:
// their keys are read once, so a colleague keeps their name and doesn't vote twice.
const stored = (key) => ["grilling-me-softly", "social-grilling", "fika"].map((prefix) => localStorage.getItem(`${prefix}-${key}`)).find(Boolean);
const voterId = stored("voter") || crypto.randomUUID();
localStorage.setItem("grilling-me-softly-voter", voterId);
// A new audience member starts with a random Springfield name; they can change it any time.
const simpsons = [
  "Homer Simpson", "Marge Simpson", "Bart Simpson", "Lisa Simpson", "Maggie Simpson", "Abe Simpson",
  "Ned Flanders", "Moe Szyslak", "Barney Gumble", "Apu Nahasapeemapetilon", "Mr. Burns", "Waylon Smithers",
  "Milhouse Van Houten", "Nelson Muntz", "Ralph Wiggum", "Chief Wiggum", "Krusty the Clown", "Sideshow Bob",
  "Principal Skinner", "Edna Krabappel", "Groundskeeper Willie", "Comic Book Guy", "Lenny Leonard", "Carl Carlson",
  "Otto Mann", "Patty Bouvier", "Selma Bouvier", "Dr. Hibbert", "Professor Frink", "Troy McClure",
  "Kent Brockman", "Mayor Quimby", "Fat Tony", "Disco Stu", "Hans Moleman", "Cletus", "Lunchlady Doris",
  "Martin Prince", "Jimbo Jones", "Rod Flanders", "Todd Flanders", "Reverend Lovejoy", "Bleeding Gums Murphy",
];
$("name").value = stored("name") || (role === "presenter" ? "Presenter" : simpsons[Math.floor(Math.random() * simpsons.length)]);
if ($("name").value) localStorage.setItem("grilling-me-softly-name", $("name").value);
$("name").addEventListener("input", () => localStorage.setItem("grilling-me-softly-name", $("name").value.trim()));

async function post(action, body) {
  const res = await fetch(base + action, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    flash(data.error || "Could not send.");
    return false;
  }
  return true;
}

function flash(message) {
  $("status").textContent = message;
  $("status").classList.add("warn");
  setTimeout(() => $("status").classList.remove("warn"), 3000);
}

function sendSubmission(body) {
  const name = $("name").value.trim();
  if (!name) {
    $("name").focus();
    return flash("Set your name first.");
  }
  return post("/submit", { voterId, name, ...body });
}

// ---------- question layout ----------
// A round shows one question at a time, with a slider to move between them (the default), or all
// its questions one below the other. The choice stays in the browser.
let oneAtATime = localStorage.getItem("grilling-me-softly-layout") !== "all";
function paintLayout() {
  document.body.classList.toggle("one-question", oneAtATime);
  $("layout").textContent = oneAtATime ? "Show all questions" : "One question at a time";
  $("layout").title = oneAtATime ? "Show every question of a round one below the other" : "Show one question of a round at a time, with a slider";
}
paintLayout();
$("layout").addEventListener("click", () => {
  oneAtATime = !oneAtATime;
  localStorage.setItem("grilling-me-softly-layout", oneAtATime ? "one" : "all");
  paintLayout();
});

// ---------- feed ----------

// What the page saved just before it reloaded itself (see auto-reload at the end).
const restore = JSON.parse(sessionStorage.getItem("grilling-me-softly-restore") || "null");
sessionStorage.removeItem("grilling-me-softly-restore");
const drafts = new Map(); // "<qid>:<qi>" -> the question's "Other" input

const rendered = new Map(); // event key -> element
const cards = new Map(); // question id -> { el, parts[] }
let state = { events: [], submissions: [], waiting: [] };

// Colab mode: Claude is waiting on this question and the presenter chooses the answer here.
// "waiting" lists only questions the presenter can answer from the page.
const deciding = (qid) => role === "presenter" && state.waiting.includes(qid);

function nearBottom() {
  return window.innerHeight + window.scrollY >= document.body.scrollHeight - 120;
}

function renderEvent(e) {
  if (e.kind === "answered") return null;
  if (e.kind === "user" || e.kind === "assistant") {
    const box = el("article", `msg ${e.kind}`);
    // Claude writes Markdown; the presenter's prompts are shown as typed.
    box.append(el("div", "who", e.kind === "user" ? "Presenter" : "Claude"), e.kind === "assistant" ? window.renderMarkdown(e.text) : el("div", "text", e.text));
    return box;
  }
  const card = el("article", "msg question");
  const who = el("div", "who", "Claude asks — vote!");
  const navSlot = el("div");
  card.append(who, navSlot);
  const parts = e.questions.map((q, qi) => renderQuestion(card, e.id, q, qi, e.source ?? "tool"));
  const nav = renderQuestionNav(e.id, parts);
  navSlot.replaceWith(nav.el);
  const decideBar = renderDecideBar(e.id, parts, e.source ?? "tool");
  card.append(decideBar.el);
  cards.set(e.id, { el: card, who, parts, nav, decideBar, event: e });
  return card;
}

function renderQuestion(card, qid, q, qi, source) {
  const wrap = el("div", "q");
  // Session-wide numbers (Q7) sit in the page's ¶ gutter; a dialog's text label stays inline.
  if (q.header) wrap.append(el("span", /^Q\d+$/.test(q.header) ? "chip num" : "chip", q.header));
  wrap.append(el("div", "text", q.question));
  // Questions asked as text carry an explanation and Claude's recommended answer.
  if (q.body) {
    const body = window.renderMarkdown(q.body);
    body.classList.add("body");
    wrap.append(body);
  }
  if (q.recommended) {
    const rec = el("div", "rec");
    const said = window.renderMarkdown(q.recommended);
    // "Claude recommends:" leads into the first paragraph of the recommendation.
    const first = said.firstElementChild;
    if (first?.tagName === "P") first.prepend(el("span", "muted", "Claude recommends: "));
    else rec.append(el("span", "muted", "Claude recommends:"));
    rec.append(said);
    wrap.append(rec);
  }
  const selected = new Set();
  // The presenter's answer in colab mode: options, a written answer, and whose suggestion it was.
  const pick = { choices: new Set(), text: "", from: "" };
  // In a round, "Yes" (accept Claude's recommendation) is often right: the presenter starts with
  // it selected and only changes the questions they disagree with.
  if (role === "presenter" && source !== "tool" && q.options[0]?.label === "Yes") pick.choices.add("Yes");
  const options = el("div", "options");
  const optionEls = q.options.map((o) => {
    const b = el("button", "option");
    b.type = "button";
    const label = el("span", "label");
    // The letter Claude uses for this option, and a mark on the one it recommends.
    if (o.letter) label.append(el("span", "letter", `(${o.letter})`), " ");
    label.append(o.label);
    if (o.letter && o.letter === q.recommendedLetter) {
      label.append(" ", el("span", "pick", "Claude's pick"));
      b.classList.add("recommended");
    }
    const bar = el("span", "bar");
    const count = el("span", "count");
    b.append(bar, label, count);
    if (o.description) b.append(el("span", "desc", o.description));
    const voters = el("span", "voters");
    b.append(voters);
    b.addEventListener("click", () => {
      if (deciding(qid)) {
        if (!q.multiSelect) {
          pick.choices = new Set([o.label]);
          pick.text = "";
        } else if (pick.choices.has(o.label)) pick.choices.delete(o.label);
        else pick.choices.add(o.label);
        pick.from = "";
        return paintPick();
      }
      if (q.multiSelect) {
        selected.has(o.label) ? selected.delete(o.label) : selected.add(o.label);
        b.classList.toggle("picked", selected.has(o.label));
      } else {
        selected.clear();
        selected.add(o.label);
        optionEls.forEach((x) => x.b.classList.toggle("picked", x.o === o));
        // One answer per question, as in Claude Code: an option replaces an "Other" answer.
        other.value = "";
        sendSubmission({ qid, qi, choices: [o.label], text: "" });
      }
    });
    options.append(b);
    return { b, o, bar, count, voters };
  });
  wrap.append(options);

  const form = el("form", "other");
  const other = el("input");
  other.maxLength = 500;
  drafts.set(`${qid}:${qi}`, other);
  other.value = restore?.drafts?.[`${qid}:${qi}`] ?? "";
  other.placeholder = q.multiSelect ? "Optional note, then vote" : "Other answer (replaces your pick)";
  const go = el("button", "", q.multiSelect ? "Vote" : "Send");
  go.type = "submit";
  form.append(other, go);
  other.addEventListener("input", () => {
    if (!deciding(qid)) return;
    pick.text = other.value.trim();
    if (!q.multiSelect && pick.text) pick.choices.clear();
    pick.from = "";
    paintPick();
  });
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    if (deciding(qid)) return; // the presenter's text is part of the answer, sent with "Send to Claude"
    const text = other.value.trim();
    if (!q.multiSelect) {
      // An "Other" answer replaces the picked option.
      if (!text) return;
      selected.clear();
      optionEls.forEach((x) => x.b.classList.remove("picked"));
    }
    if (await sendSubmission({ qid, qi, choices: [...selected], text })) other.value = "";
  });
  wrap.append(form);

  const answers = el("ul", "answers");
  const final = el("div", "final");
  wrap.append(answers, final);
  card.append(wrap);

  const part = { q, qi, qid, wrap, pick, optionEls, form, go, other, answers, final };
  function paintPick() {
    for (const x of optionEls) x.b.classList.toggle("chosen", pick.choices.has(x.o.label));
    if (document.activeElement !== other) other.value = pick.text;
    cards.get(qid)?.decideBar.update();
  }
  part.paintPick = paintPick;
  return part;
}

// The slider over a round's questions. Only one question shows when the page is in the
// one-at-a-time layout; with all questions shown the slider is hidden.
function renderQuestionNav(qid, parts) {
  const nav = el("div", "qnav");
  const prev = el("button", "", "‹");
  prev.type = "button";
  prev.setAttribute("aria-label", "Previous question");
  const next = el("button", "", "›");
  next.type = "button";
  next.setAttribute("aria-label", "Next question");
  const slider = el("input");
  slider.type = "range";
  slider.min = "0";
  slider.max = String(parts.length - 1);
  slider.step = "1";
  slider.setAttribute("aria-label", "Question");
  const where = el("span", "where");
  nav.append(prev, slider, next, where);
  nav.hidden = parts.length < 2;
  let index = 0;
  const show = (i) => {
    index = Math.max(0, Math.min(parts.length - 1, i));
    slider.value = String(index);
    parts.forEach((p, j) => p.wrap.classList.toggle("current", j === index));
    prev.disabled = index === 0;
    next.disabled = index === parts.length - 1;
    const header = parts[index].q.header;
    where.textContent = `${header ? `${header} · ` : ""}${index + 1} of ${parts.length}`;
  };
  slider.addEventListener("input", () => show(Number(slider.value)));
  prev.addEventListener("click", () => show(index - 1));
  next.addEventListener("click", () => show(index + 1));
  show(restore?.slides?.[qid] ?? 0);
  return { el: nav, show, index: () => index };
}

// Same wording the server sends to Claude.
function answerText(pick) {
  const choices = [...pick.choices].join(", ");
  const value = choices && pick.text ? `${choices} (${pick.text})` : choices || pick.text;
  return value && pick.from ? `${value} (suggested by ${pick.from})` : value;
}

// source: "tool" (an AskUserQuestion dialog the ask hook holds), "text" (a round written as text)
// or "round" (posted to the page with post_round). Rounds go in with the presenter's next prompt,
// and may be sent with questions left open.
function renderDecideBar(qid, parts, source) {
  const bar = el("div", "decide");
  const isRound = source !== "tool";
  const waitingTitle = {
    tool: "Colab mode: Claude is waiting for your answer",
    text: "Colab mode: choose the answers for this round",
    round: "Answer this round here: Claude posted it to this page only",
  }[source];
  const liveTitle = "Claude is waiting for your answers on this page";
  const title = el("div", "decide-title", waitingTitle);
  // Shown instead when Claude Code asked in the terminal, because no ask hook held the question.
  const notWaiting = el(
    "p",
    "hint",
    "Claude isn't waiting for an answer from this page: the ask hook didn't hold this question, so Claude Code shows it in your terminal. Answer it there; the votes above help. To answer from here next time, install the ask hook (README, “Colab mode”) and start a new Claude session.",
  );
  bar.append(title, notWaiting);
  const preview = el("ul", "preview");
  const send = el("button", "", isRound ? "Send with my next prompt" : "Send to Claude");
  send.type = "button";
  const terminal = el("button", "", "Answer in terminal");
  terminal.type = "button";
  const actions = el("div", "actions");
  actions.append(send, terminal);
  bar.append(preview, actions);
  // A round goes in one of two ways: straight back to a post_round call that is still waiting
  // ("live"), or with the presenter's next prompt in the terminal.
  const where = source === "round" ? "Claude posted this round to the page" : "Claude asked this round as text";
  const laterHint = `${where}, and nothing is waiting for it now. Answer in any order and change answers until you send; questions you leave open stay open. After sending, type anything in the terminal (for example “go”): the answers go in with that prompt.`;
  const liveHint = "Answer in any order and change answers until you send; questions you leave open stay open. Send to Claude hands the answers straight to Claude, which carries on. Esc in the terminal stops the wait.";
  const roundHint = el("p", "hint", laterHint);
  if (isRound) bar.append(roundHint);
  const setLive = (live) => {
    if (!isRound) return;
    send.textContent = live ? "Send to Claude" : "Send with my next prompt";
    terminal.hidden = !live;
    roundHint.textContent = live ? liveHint : laterHint;
    title.textContent = live ? liveTitle : waitingTitle;
  };
  setLive(false);
  send.addEventListener("click", () =>
    post("/decide", { qid, picks: parts.map((p) => ({ choices: [...p.pick.choices], text: p.pick.text, from: p.pick.from })) }),
  );
  terminal.addEventListener("click", () => post("/decide", { qid, terminal: true }));
  const update = () => {
    preview.replaceChildren(
      ...parts.map((p) => {
        const li = el("li", "jump");
        // Click a line to go to that question.
        li.addEventListener("click", () => {
          cards.get(qid)?.nav.show(p.qi);
          p.wrap.scrollIntoView({ block: "nearest", behavior: "smooth" });
        });
        const open = isRound ? "— open" : "pick an option or use a suggestion";
        li.append(el("span", "muted", `${p.q.header || p.q.question}: `), el("strong", answerText(p.pick) ? "" : "muted", answerText(p.pick) || open));
        return li;
      }),
    );
    send.disabled = isRound ? parts.every((p) => !answerText(p.pick)) : parts.some((p) => !answerText(p.pick));
  };
  const setWaiting = (waiting) => {
    title.textContent = waiting ? waitingTitle : "Colab mode: answer in the terminal";
    notWaiting.hidden = waiting;
    preview.hidden = !waiting;
    actions.hidden = !waiting;
  };
  update();
  return { el: bar, update, setWaiting, setLive };
}

function updateCards() {
  for (const [qid, card] of cards) {
    const answered = state.events.find((e) => e.kind === "answered" && e.id === qid);
    card.el.classList.toggle("closed", !!answered);
    const presenterDecides = deciding(qid);
    card.el.classList.toggle("deciding", presenterDecides);
    // In colab mode the presenter always sees the bar: either to send the answer, or to learn
    // that Claude asked in the terminal (no ask hook), instead of votes silently going nowhere.
    card.decideBar.el.hidden = !(role === "presenter" && !answered && (state.colab || card.event.source === "round"));
    card.decideBar.setWaiting(presenterDecides);
    if (presenterDecides) card.decideBar.setLive((state.liveRounds ?? []).includes(qid));
    card.who.textContent = answered
      ? "Claude asked"
      : state.colab && state.waiting.includes(qid)
        ? role === "presenter"
          ? "Claude asks — choose the answer"
          : "Claude asks — vote! The presenter picks the answer"
        : "Claude asks — vote!";
    for (const part of card.parts) {
      const subs = state.submissions.filter((s) => s.qid === qid && s.qi === part.qi);
      const voted = subs.filter((s) => s.choices.length).length || 1;
      for (const o of part.optionEls) {
        const who = subs.filter((s) => s.choices.includes(o.o.label)).map((s) => s.name);
        o.count.textContent = who.length ? String(who.length) : "";
        o.bar.style.width = `${(who.length / voted) * 100}%`;
        o.voters.textContent = who.join(", ");
        o.b.disabled = !!answered;
      }
      part.form.hidden = !!answered;
      part.go.hidden = presenterDecides;
      part.other.placeholder = presenterDecides ? "Or write the answer yourself" : part.q.multiSelect ? "Optional note, then vote" : "Other answer (replaces your pick)";
      if (presenterDecides) part.paintPick();
      // The audience sees written answers; the presenter also sees bare votes, to take or use one as is.
      const listed = role === "presenter" && !answered ? subs : subs.filter((s) => s.text);
      part.answers.replaceChildren(...listed.map((s) => renderSubmission(s, presenterDecides ? part : undefined, !!answered)));
      const finalAnswer = answered?.answers?.[part.q.question];
      const queued = role === "presenter" && card.event.source !== "tool" && finalAnswer && !finalAnswer.startsWith("in the session:");
      const delivered = (state.deliveredRounds ?? []).includes(qid);
      const note = queued ? (delivered ? " — sent to Claude" : " — Claude gets it with your next prompt") : "";
      part.final.textContent = !answered ? "" : finalAnswer === undefined ? "Left open" : `Answered: ${finalAnswer}${note}`;
    }
  }
}

function renderSubmission(s, decidingPart, closed = false) {
  const li = el("li", s.taken ? "taken" : "");
  li.append(el("strong", "", s.name), document.createTextNode(s.choices.length ? ` (${s.choices.join(", ")}): ` : ": "), el("span", "", s.text));
  if (s.delivered) li.append(el("span", "tag", "sent to Claude"));
  else if (s.taken) li.append(el("span", "tag", "taken"));
  if (decidingPart) {
    // Colab mode: make this colleague's answer the one Claude gets.
    const b = el("button", "take", "Use");
    b.type = "button";
    b.addEventListener("click", () => {
      Object.assign(decidingPart.pick, { choices: new Set(s.choices), text: s.text, from: s.name });
      decidingPart.other.value = s.text;
      decidingPart.paintPick();
    });
    li.append(b);
  } else if (role === "presenter" && !s.delivered && !closed) {
    const b = el("button", "take", s.taken ? "Untake" : "Take");
    b.type = "button";
    b.addEventListener("click", () => post("/take", { id: s.id, taken: !s.taken }));
    li.append(b);
  }
  return li;
}

let shownSession;

function apply(next) {
  // The presenter ran /clear: the viewer follows the new session, and the page starts over.
  if (shownSession && next.sessionId && next.sessionId !== shownSession) {
    $("feed").replaceChildren();
    rendered.clear();
    cards.clear();
    drafts.clear();
    window.scrollTo(0, 0);
  }
  if (next.sessionId) shownSession = next.sessionId;
  state = next;
  $("role").textContent = [role === "presenter" ? "presenter" : "", state.colab ? "colab mode" : ""].filter(Boolean).map((t) => `· ${t}`).join(" ");
  const stick = nearBottom();
  for (const e of state.events) {
    const key = `${e.kind}:${e.id}`;
    if (rendered.has(key)) continue;
    const node = renderEvent(e);
    rendered.set(key, node);
    if (node) $("feed").append(node);
  }
  updateCards();
  const general = state.submissions.filter((s) => !s.qid);
  $("comments").replaceChildren(...general.slice().reverse().map(renderSubmission));
  if (!state.events.length) $("feed").replaceChildren(el("p", "hint", "Waiting for the session to start…"));
  else $("feed").querySelector(":scope > p.hint")?.remove();
  if (!restored) restorePosition();
  else if (stick) window.scrollTo(0, document.body.scrollHeight);
}

// ---------- auto-reload ----------
// The server reads public/ from disk on every request, so a changed file is live at once.
// The page notices and reloads itself, keeping scroll position, drafts and focus.

let restored = !restore;
const viaTunnel = location.hostname.endsWith(".trycloudflare.com");

function restorePosition() {
  restored = true;
  if (restore.bottom) window.scrollTo(0, document.body.scrollHeight);
  else window.scrollTo(0, restore.y);
  const field = restore.focus === "comment" ? $("comment") : drafts.get(restore.focus);
  if (field) {
    field.focus({ preventScroll: true });
    field.setSelectionRange?.(restore.caret ?? field.value.length, restore.caret ?? field.value.length);
  }
}

function saveForReload() {
  const focused = document.activeElement;
  const draftKey = [...drafts].find(([, input]) => input === focused)?.[0];
  sessionStorage.setItem(
    "grilling-me-softly-restore",
    JSON.stringify({
      y: window.scrollY,
      bottom: nearBottom(),
      drafts: Object.fromEntries([...drafts].filter(([, input]) => input.value).map(([key, input]) => [key, input.value])),
      comment: $("comment").value,
      slides: Object.fromEntries([...cards].map(([qid, card]) => [qid, card.nav.index()])),
      focus: focused === $("comment") ? "comment" : draftKey,
      caret: focused?.selectionStart,
    }),
  );
}

if (restore?.comment) $("comment").value = restore.comment;

const watched = ["/app.js", "/markdown.js", "/app.css", location.pathname];
let versions;

async function checkForUpdate() {
  if (document.hidden) return;
  try {
    const now = await Promise.all(watched.map((url) => fetch(url, { cache: "no-store" }).then((r) => (r.ok ? r.text() : null))));
    if (now.includes(null)) return; // link expired or server restarting: leave the page as it is
    if (versions && now.some((text, i) => text !== versions[i])) {
      saveForReload();
      location.reload();
      return;
    }
    versions = now;
  } catch {
    // offline for a moment: try again next round
  }
}
checkForUpdate();
// Through the tunnel every request counts, so check less often there.
setInterval(checkForUpdate, viaTunnel ? 10_000 : 2000);

$("comment-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const text = $("comment").value.trim();
  if (text && (await sendSubmission({ text }))) $("comment").value = "";
});

// Live updates come as a server-sent event stream. Cloudflare quick tunnels don't pass such a
// stream through, so behind one (or with ?poll in the address) the page asks for the state every
// 2 s instead. Anywhere else it falls back to that too if the stream sends nothing for 6 s.
let polling = false;

function connect() {
  if (viaTunnel || new URLSearchParams(location.search).has("poll")) return startPolling();
  const source = new EventSource(base + "/events");
  let received = false;
  source.onopen = () => ($("status").textContent = "connecting…");
  source.onmessage = (m) => {
    received = true;
    $("status").textContent = "live";
    apply(JSON.parse(m.data));
  };
  source.onerror = () => {
    if (received) $("status").textContent = "reconnecting…";
  };
  setTimeout(() => {
    if (received) return;
    source.close();
    startPolling();
  }, 6000);
}

function startPolling() {
  if (polling) return;
  polling = true;
  const poll = async () => {
    try {
      const res = await fetch(base + "/state", { cache: "no-store" });
      if (res.status === 410) {
        $("status").textContent = "link expired";
        return;
      }
      if (res.ok) {
        apply(await res.json());
        $("status").textContent = "live (polling)";
      }
    } catch {
      $("status").textContent = "reconnecting…";
    }
    setTimeout(poll, 2000);
  };
  poll();
}

connect();
