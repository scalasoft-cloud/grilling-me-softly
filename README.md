# grilling-me-softly

Share a Claude Code grilling session with colleagues. They follow along live in a
browser, vote on the questions Claude asks, and suggest answers. You decide what goes
back into the session.

- **Markdown.** Claude's replies, question explanations and recommendations are rendered as
  Markdown (headings, lists, tables, code, quotes, links) by `public/markdown.js`, which builds
  page elements and never treats text as HTML. Only `http(s)` links become links.
- **One question at a time.** A round shows one question, with a slider to move through
  it. **Show all questions** in the header lists them one below the other instead; each browser
  remembers its own choice.
- **Text only.** Colleagues see your prompts, Claude's text replies, and Claude's
  questions with their answers: both `AskUserQuestion` dialogs and rounds asked as text in
  the grilling skill's format (`❓ **Q1** - **Title**: …`, options `- (a) …`, `➡️` recommendation).
  Each round becomes a voting card. A question with no options gets a **Yes** option, which
  accepts Claude's recommendation. Tool calls, tool output, file contents,
  thinking, skill bodies and `<system-reminder>` blocks (CLAUDE.md, memory, account
  details) are never sent to the browser. The filter is `src/transcript.ts`.
- **Two secret links.** The audience link lets people watch, vote and comment. The
  presenter link also lets you **Take** a vote or comment. Both links expire (default
  3 hours) and stop working when you stop the server. Every start creates new links.
- **You stay the gate.** Audience input reaches Claude only if you Take it and the
  optional hook is installed. It is then added to your next prompt, marked as data
  rather than instructions.

Node 24 runs the TypeScript directly: no build, no dependencies.

## Install

```bash
brew install scalasoft-cloud/tap/grilling-me-softly
```

This installs three commands, plus Node and `cloudflared`: `grilling-me-softly` (the viewer),
and the two optional hooks `grilling-me-softly-hook` and `grilling-me-softly-ask-hook`.

Without Homebrew, with Node 24 or later: clone this repo and run `npm link` in it.

## Run a training

```bash
# 1. Start the viewer for the repo you'll grill in. It waits for the NEXT session started there.
grilling-me-softly --project ~/src/my-project --tunnel

# 2. In another terminal, start a fresh session in that repo and grill
cd ~/src/my-project && claude
> /grilling <topic>
```

The viewer prints:

- `Presenter`: a local link, for your own browser only.
- `Audience, share this`: the public link to post in the meeting chat (your own domain or
  `trycloudflare.com`, see [Your own domain](#your-own-domain)).

Without `--tunnel`, only the local audience link is printed.

| Option | Default | |
| --- | --- | --- |
| `--project <dir>` | current directory | Repo the Claude session runs in |
| `--session <id or path>` | wait for a new one | Follow a session that already exists |
| `--port <n>` | 4777 | Local port; the server only listens on 127.0.0.1 |
| `--ttl <minutes>` | 180 | Links stop working after this |
| `--tunnel` | off | Start `cloudflared` and print the public link: your named tunnel if `GRILLING_ME_SOFTLY_CLOUDFLARED_TOKEN` is set, else a quick tunnel |
| `--title <text>` | grilling me softly | Title shown on the page and in the browser tab |
| `--colab` | off | Colab mode: you answer Claude's questions from the presenter page (needs the ask hook) |
| `-h`, `--help` | | Print the options and exit |

Stop with Ctrl-C: the tunnel closes and the links are dead.

### Your own domain

A named Cloudflare tunnel gives a stable link on your own domain, and it passes the live
stream through, so the audience page updates as fast as the local one.

1. In the Cloudflare dashboard (Zero Trust → Networks → Tunnels), create a tunnel and add a
   public hostname, e.g. `grilling.example.com`, with service `http://127.0.0.1:4777`
   (the viewer's `--port`).
2. Set the tunnel's token in the environment the viewer starts from, for every shell
   (`~/.zshenv`) or only below some folders (a direnv `.envrc`):
   ```bash
   export GRILLING_ME_SOFTLY_CLOUDFLARED_TOKEN=<token>
   ```
3. Run the viewer with `--tunnel`. It reads the hostname from the routing cloudflared receives
   and prints `https://grilling.example.com/a/<token>`. If the hostname points at another port,
   it says so instead.

The token is handed to `cloudflared` through its environment, not its command line. Anyone can
open the hostname, so put a Cloudflare Access policy in front of it if the session shouldn't be public.

**`/clear` clears the page too.** When you run `/clear` in the followed session, Claude Code
starts a new session that records which one it came from. The viewer switches to it and the page
starts over: messages, cards, votes, comments and question numbers. The links stay the same, and
open pages empty themselves. Other sessions in the same folder, and forks, don't affect the page.

## Send audience input to Claude (optional hook)

Add a `UserPromptSubmit` hook, for example in `~/.claude/settings.json`:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          { "type": "command", "command": "grilling-me-softly-hook", "timeout": 10 }
        ]
      }
    ]
  }
}
```

The hook does nothing unless a viewer is running **and** the prompt comes from the session
it follows (checked by session id), so it can stay installed. When you have taken items,
your next prompt carries them once, for example:

```
- "Lu" on "Partial refunds?": picked "No" and wrote "Points per line get messy with vouchers"
```

## Colab mode: answer Claude from the presenter page

Start the viewer with `--colab`, with the ask hook below and the prompt hook from the previous
section in your user settings (or the grilled repo's). When Claude asks a question
(`AskUserQuestion`), the terminal dialog doesn't appear. Instead:

1. The question card shows "Claude is waiting for your answer" on the presenter page.
   Colleagues see that the presenter picks the answer, and they keep voting.
2. You build the answer: click an option, press **Use** on a colleague's answer, or type
   one yourself. The bar under the card shows exactly what Claude will get, for example
   `Product decides, the vendor only executes (suggested by Alex)`.
3. **Send to Claude** answers the question, just as if you had picked it in the terminal.
   **Answer in terminal** brings the normal dialog back.

**Rounds asked as text** have no dialog to hold, so their decide bar says **Send with my next
prompt**. The answers go in with whatever you type next in the terminal ("go" is enough),
through the prompt hook (`grilling-me-softly-hook`). If you answer in the terminal instead, the round closes
with your reply.

The terminal dialog also comes back if the viewer stops, after 25 minutes without an answer,
or for any session the viewer doesn't follow. Without `--colab` the hook does nothing.

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "AskUserQuestion|mcp__.*__post_round",
        "hooks": [
          { "type": "command", "command": "grilling-me-softly-ask-hook", "timeout": 1800 }
        ]
      }
    ]
  }
}
```

Keep `timeout` (seconds) above the hook's own 25-minute limit, or Claude Code stops the hook
first. Claude Code taking the answer from the hook was tested with Claude Code 2.1.332.

## Rounds on the page: the `post_round` tool

The viewer is also a small MCP server at `http://127.0.0.1:<port>/mcp` (plain HTTP, no
session state, no install). It offers one tool, `post_round`. While a viewer runs, its
instructions tell Claude to post each round of questions there instead of writing them in
the reply. A round can have any number of questions and options, and it appears **only on the
page**.

- **Answering.** The presenter answers on the page, in any order, and can change answers
  until sending. Every question with a recommendation has **Yes** (accept Claude's
  recommendation) first, and it starts out selected for the presenter. Questions can be left
  open.
- **No switching to the terminal.** `post_round` waits until the presenter presses **Send to
  Claude**, and returns the answers as its result; Claude carries on at once. While it waits,
  the viewer reports progress every 15 s, which keeps Claude Code's 60 s timeout from cutting
  the call. After 2 minutes Claude Code moves the call to the background, and Claude says the
  round is on the page; the answers still reach it the moment they're sent. **Answer in
  terminal** ends the wait. Esc in the terminal does too; answers sent after that go in with
  your next prompt.
- **Which session.** Claude Code doesn't say which session an MCP call comes from, and may
  write the call to the transcript only after it returns. So the ask hook (`grilling-me-softly-ask-hook`,
  matcher `AskUserQuestion|mcp__.*__post_round`) reports each `post_round` call from the
  followed session just before it runs, and the call is matched by its id
  (`claudecode/toolUseId`). Without the hook, the viewer falls back to the transcript, which can
  come too late; Claude then asks as text.
- **Registration.** Run once (expects the viewer on the default port 4777):
  `claude mcp add --transport http --scope user grilling-me-softly http://127.0.0.1:4777/mcp`
- **Start the viewer before Claude.** Claude Code connects to MCP servers when a session
  starts. Without a reachable viewer the tool is missing, and Claude asks as text, which
  the page still shows as cards.
- **Only the followed session.** A call from any other session gets "ask as text" back.
- **Only this machine.** `/mcp` answers only local requests: not through the tunnel, and not
  from a web page.
- `GRILLING_ME_SOFTLY_DEBUG=1 grilling-me-softly …` logs the MCP requests and the matching.

## Before you share the link

- **Use a fresh session just for the training.** Filtering removes tool output, but
  Claude's own replies can still quote a file or a value it read. Don't load
  credentials or open customer data in that session.
- **A link is a password.** Anyone who has the audience link can watch and post until
  it expires. Post it only in the meeting chat.
- **Quick tunnels don't pass the live stream through.** Behind a `trycloudflare.com` link the
  page asks for updates every 2 s instead, so it lags slightly behind the local view. Add
  `?poll` to a local link to see the same behaviour.
- **Some networks don't resolve `trycloudflare.com` names** right away, or at all (DNS
  filters). Open the shared link once yourself before the training.
- **Quick tunnels are public.** `trycloudflare.com` links have no login and are meant for
  testing. Check that your company allows them. Without `--tunnel`, colleagues on the
  same network can use an SSH or VPN route instead.
- **Names are not logins.** Anyone can type any name. That's fine for a training, not
  for anything that matters.

## Tests

```bash
npm test
```

The parser relies on Claude Code's transcript format, which is not a documented
interface. If the view goes blank after a Claude Code update, start with
`src/transcript.ts`.
