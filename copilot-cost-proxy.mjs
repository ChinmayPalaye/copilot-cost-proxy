#!/usr/bin/env node
// Sits between an ACP client and `copilot --acp`, adds session cost to usage_update.
import { spawn } from "node:child_process";
import { closeSync, fstatSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const COST_EVENTS = ["session.usage_checkpoint", "session.shutdown"];
const TRACKED_METHODS = ["session/load", "session/resume", "session/prompt"];

const trackedRequests = new Map(); // request id -> sessionId
const costLogs = new Map(); // sessionId -> { offset, credits }

const copilotHome = process.env.COPILOT_HOME || join(homedir(), ".copilot");
const sessionFile = (sessionId, name) => join(copilotHome, "session-state", sessionId, name);

const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");

function readNewLines(path, offset) {
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    const start = size < offset ? 0 : offset; // the log shrinks if it is rewritten
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    const end = buffer.lastIndexOf("\n") + 1;
    return { lines: buffer.toString("utf8", 0, end).split("\n"), offset: start + end };
  } finally {
    closeSync(fd);
  }
}

function readCost(sessionId) {
  const log = costLogs.get(sessionId) ?? { offset: 0, credits: null };
  costLogs.set(sessionId, log);
  try {
    const { lines, offset } = readNewLines(sessionFile(sessionId, "events.jsonl"), log.offset);
    log.offset = offset;
    for (const line of lines.filter((l) => l.includes("totalNanoAiu"))) {
      try {
        const { type, data } = JSON.parse(line);
        if (COST_EVENTS.includes(type) && typeof data?.totalNanoAiu === "number") log.credits = data.totalNanoAiu / 1e9;
      } catch { /* ignore malformed JSON */ }
    }
  } catch { /* cost is optional */ }
  return log.credits === null ? undefined : { amount: log.credits, currency: "credits" };
}

function saveContext(sessionId, { used, size }) {
  try {
    writeFileSync(sessionFile(sessionId, "proxy-context.json"), JSON.stringify({ used, size }));
  } catch { /* only needed when the chat is reopened */ }
}

function sendUsage(sessionId, cost) {
  let context;
  try {
    context = JSON.parse(readFileSync(sessionFile(sessionId, "proxy-context.json"), "utf8"));
  } catch { return; }
  const update = { sessionUpdate: "usage_update", ...context, cost };
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}

function readTitle(sessionId) {
  try {
    const yaml = readFileSync(sessionFile(sessionId, "workspace.yaml"), "utf8");
    const match = yaml.match(/^name:\s*(.*(?:\r?\n[ \t]+.*)*)/m);
    if (!match) return;
    let title = match[1].replace(/^[|>][+-]?\d*/, "").replace(/\s+/g, " ").trim();
    if (title.startsWith('"')) {
      try { title = JSON.parse(title); } catch { title = title.slice(1, -1); }
    } else if (title.startsWith("'")) {
      title = title.slice(1, -1).replaceAll("''", "'");
    }
    title = title.replace(/\s+/g, " ").trim();
    return title.length > 80 ? title.slice(0, 77) + "..." : title;
  } catch { /* title is optional */ }
}

function sendTitle(sessionId) {
  const title = readTitle(sessionId);
  if (!title) return;
  const update = { sessionUpdate: "session_info_update", title };
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}

// Copilot may write the final total shortly after it replies
async function sendCostUntilSettled(sessionId) {
  let lastAmount = null;
  for (let attempt = 0; attempt < 15; attempt++) {
    const cost = readCost(sessionId);
    if (cost?.amount !== lastAmount) sendUsage(sessionId, cost);
    lastAmount = cost?.amount;
    await sleep(200);
  }
  sendTitle(sessionId);
}

function handleClientLine(line) {
  try {
    const { id, method, params } = JSON.parse(line);
    if (TRACKED_METHODS.includes(method)) trackedRequests.set(id, params.sessionId);
  } catch { /* ignore malformed JSON */ }
  agent.stdin.write(line + "\n");
}

function handleAgentLine(line) {
  let message;
  try { message = JSON.parse(line); } catch { return process.stdout.write(line + "\n"); }

  const { id, method, params } = message;
  if (method === "session/update" && params?.update?.sessionUpdate === "usage_update") {
    saveContext(params.sessionId, params.update);
    params.update.cost = readCost(params.sessionId) ?? params.update.cost;
  }
  send(message);

  if (!method && trackedRequests.has(id)) {
    sendTitle(trackedRequests.get(id));
    sendCostUntilSettled(trackedRequests.get(id));
    trackedRequests.delete(id);
  }
}

const bin = process.env.COPILOT_BIN || "copilot";
const args = ["--acp", ...process.argv.slice(2)];
const stdio = ["pipe", "pipe", "inherit"];
// Windows needs shell to start copilot.cmd
const agent = process.platform === "win32"
  ? spawn([bin, ...args].map((arg) => `"${arg}"`).join(" "), { shell: true, stdio })
  : spawn(bin, args, { stdio });

createInterface({ input: process.stdin })
  .on("line", handleClientLine)
  .on("close", () => agent.stdin.end());
createInterface({ input: agent.stdout }).on("line", handleAgentLine);
agent.on("close", (code) => process.exit(code ?? 0));
