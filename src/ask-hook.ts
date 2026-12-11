#!/usr/bin/env node
// PreToolUse hook for two tools.
//
// post_round (the viewer's own MCP tool): tells the viewer, before the call runs, which session
// posts this round. The MCP request itself doesn't say, and Claude Code may write the call to the
// transcript only after it returns, so without this hook the viewer can't place the round in time.
// Only the session the viewer follows is reported; the call itself always goes ahead.
//
// AskUserQuestion, in colab mode (server started with --colab):
// It registers the question with the viewer and waits until the presenter picks the answer in
// the browser, then hands that answer to Claude Code, which then shows no dialog.
// Every other case falls through to the normal terminal dialog: no viewer, another session,
// colab mode off, the presenter chose "answer in terminal", the viewer went away, or the wait
// ran out. The hook never blocks a question for good.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isRoundTool } from "./transcript.ts";

// Keep this below the hook's "timeout" in settings.json (see README), so the hook gives up
// cleanly before Claude Code kills it.
const GIVE_UP_AFTER_MS = 25 * 60_000;

interface Viewer {
  port: number;
  hookToken: string;
  sessionId?: string;
  colab?: boolean;
  learning?: boolean; // written by viewers from before the rename
}

function findViewer(sessionId: string, needColab = true): Viewer | undefined {
  const dir = path.join(os.homedir(), ".grilling-me-softly");
  for (const f of fs.readdirSync(dir).filter((name) => /^viewer-\d+\.json$/.test(name))) {
    try {
      const v: Viewer = JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      if ((!needColab || v.colab || v.learning) && v.sessionId === sessionId) return v;
    } catch {}
  }
  return undefined;
}

async function main() {
  const input = JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  if (typeof input.tool_use_id !== "string") return;
  if (isRoundTool(input.tool_name)) {
    const viewer = findViewer(input.session_id, false);
    if (!viewer) return;
    await fetch(`http://127.0.0.1:${viewer.port}/h/${viewer.hookToken}/round`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: input.tool_use_id, input: input.tool_input }),
      signal: AbortSignal.timeout(3000),
    });
    return; // no output: the call goes ahead
  }
  if (input.tool_name !== "AskUserQuestion") return;
  const viewer = findViewer(input.session_id);
  if (!viewer) return;

  const base = `http://127.0.0.1:${viewer.port}/h/${viewer.hookToken}`;
  const id = input.tool_use_id;
  const ask = await fetch(`${base}/ask`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, input: input.tool_input }),
    signal: AbortSignal.timeout(3000),
  });
  if (!ask.ok || (await ask.json()).status !== "waiting") return;

  const deadline = Date.now() + GIVE_UP_AFTER_MS;
  while (Date.now() < deadline) {
    let decision: { status: string; answers?: Record<string, string> };
    try {
      const res = await fetch(`${base}/decision/${id}`, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) return;
      decision = await res.json();
    } catch {
      return; // viewer stopped: let the presenter answer in the terminal
    }
    if (decision.status === "terminal") return;
    if (decision.status === "answered" && decision.answers) {
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "allow",
            updatedInput: { ...input.tool_input, answers: decision.answers },
          },
        }),
      );
      return;
    }
  }
  // Out of time: tell the viewer, then fall through to the terminal dialog.
  await fetch(`${base}/release/${id}`, { method: "POST", signal: AbortSignal.timeout(3000) }).catch(() => {});
}

try {
  await main();
} catch {
  // Anything unexpected: the normal dialog appears.
}
