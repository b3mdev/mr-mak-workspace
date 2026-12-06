#!/usr/bin/env node
// Scriptable stand-in for the `openmausbot` headless CLI, used by the MausBot
// service tests. Run it with `node fake-openmausbot.mjs <verb> ...`.
//
// Its --json shapes, progress lines, target rules and exit codes follow the
// real CLI (OpenMausBot server/headless: main.ts, run.ts, output.ts,
// context.ts, client.ts `explain`, commands.ts `doctor`, login.ts `whoami`):
//  - stdout carries exactly one JSON document, pretty-printed; failures are
//    { ok: false, error, hint?, exitCode }. Progress is JSON lines on stderr
//    ({ event: "started", threadId, target, sendId, messageId, since }, then
//    { event: "job", threadId, state, reason, counts }); --quiet drops them.
//  - A command names exactly one target: a positional bot (id or name), or
//    --bot ID, --channel ID or --thread ID. `wait BOT --thread ID` is a usage
//    error (exit 2), as in the real CLI; use `wait --thread ID` or
//    `wait BOT --task ID`.
//  - run returns the wait_for_conversation result plus ok, exitCode, threadId,
//    reply { text, from, files }, sendId and since. wait returns the raw
//    result (status, state, taskId, job, messages): no `reply`, `ok` or
//    `threadId`, so a caller must read the last bot text message.
//  - A stopped conversation ends as state "failed" (root node "cancelled").
//  - Exit: 0 done, 1 failed/stopped/idle-run, 2 usage, 3 needs input,
//    4 timed out OR needs sign-in, 5 unreachable / not allowed, 7 not found.
//
// Control:
//   FAKE_MAUSBOT_DIR       state directory. Every invocation appends
//                          { argv, verb, scenario, stdin, snapshot, pid, at }
//                          to calls.jsonl there.
//   FAKE_MAUSBOT_SCENARIO  default scenario when no scenario file exists.
//   FAKE_MAUSBOT_SNAPSHOT  optional file whose content is copied into each
//                          call record (proves state was saved before dispatch).
//   <dir>/scenario         plain-text scenario; overrides the environment and
//                          can be changed mid-test.
//   <dir>/scenario.<verb>  per-verb override (e.g. scenario.wait).
//   <dir>/hold             while present, a running run/wait keeps waiting
//                          (bounded by --timeout, then exit 4 timed-out).
//   <dir>/release-lost     lets the hung first run of the lost scenario exit.
//   <dir>/interrupted/<t>  written by `interrupt`; thread t is stopped.
//   <dir>/threads/<t>      written by run/send: the bot that owns thread t.
//
// Scenarios: ok, approval, timeout, lost, expired, signed-out, not-allowed,
// unavailable, failed, cancel. Thread IDs derive from bot + --send-id, so a
// retry with the same send ID reuses the same conversation.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';

const VERSION = '0.9.1';
const SERVER = 'http://127.0.0.1:8787';
const BOTS = [
  { id: 'bot-codex', name: 'Codex reviewer', title: 'Reviews repositories', section: 'Bento', busy: false, activity: 'idle', approvalMode: 'ask' },
  { id: 'bot-claude', name: 'Claude helper', title: null, section: null, busy: true, activity: 'working', approvalMode: 'ask' },
];
const REPLY = '# README review\n\nThe README is **clear**.\n\n- Add a setup section\n- See [notes](notes.md)\n';

const dir = process.env.FAKE_MAUSBOT_DIR || '';
const argv = process.argv.slice(2);
const BOOLEAN = new Set(['json', 'quiet', 'help', 'tree', 'dry-run', 'strict', 'force', 'yes', 'version']);
const flags = {}; const positional = [];
for (let index = 0; index < argv.length; index++) {
  const item = argv[index];
  if (item.startsWith('--') && item.length > 2) {
    const [key, inline] = item.slice(2).split(/=(.*)/s);
    if (BOOLEAN.has(key)) flags[key] = true;
    else if (inline !== undefined) flags[key] = inline;
    else if (index + 1 < argv.length) flags[key] = argv[++index];
    else flags[key] = '';
    continue;
  }
  positional.push(item);
}
const twoWord = ['bots', 'threads'].includes(positional[0]) && ['list', 'get'].includes(positional[1]);
const verb = twoWord ? `${positional[0]} ${positional[1]}` : positional[0] || '';
const args = positional.slice(twoWord ? 2 : 1);
const file = name => path.join(dir, name);
const readText = name => { try { return readFileSync(file(name), 'utf8').trim(); } catch { return ''; } };
const verbKey = verb.split(' ')[0];
const scenario = (dir && (readText(`scenario.${verbKey}`) || readText('scenario'))) || process.env.FAKE_MAUSBOT_SCENARIO || 'ok';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

class CliError extends Error { constructor(message, exitCode, hint) { super(message); this.exitCode = exitCode; this.hint = hint; } }
const usage = (message, hint) => new CliError(message, 2, hint);

function duration(raw, name) {
  if (raw === undefined) return 30 * 60_000;
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/.exec(String(raw).trim());
  const ms = match ? Math.round(Number(match[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] || 's']) : NaN;
  if (!Number.isFinite(ms) || ms < 1000 || ms > 86_400_000) throw usage(`${name} must be a duration from 1s to 1d, such as 90, 90s, 5m or 2h`);
  return ms;
}
async function readStdin() {
  if (!positional.includes('-')) return null;
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}
function record(stdin) {
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  let snapshot = null;
  if (process.env.FAKE_MAUSBOT_SNAPSHOT) { try { snapshot = readFileSync(process.env.FAKE_MAUSBOT_SNAPSHOT, 'utf8'); } catch {} }
  appendFileSync(file('calls.jsonl'), JSON.stringify({ argv, verb, scenario, stdin, snapshot, pid: process.pid, at: Date.now() }) + '\n');
}
const out = value => process.stdout.write(JSON.stringify(value, null, 2) + '\n');
const progress = value => { if (!flags.quiet) process.stderr.write(JSON.stringify(value) + '\n'); };
const threadOf = (botId, sendId) => 't-' + createHash('sha1').update(`${botId}\n${sendId}`).digest('hex').slice(0, 12);
const interrupted = thread => Boolean(dir) && existsSync(path.join(dir, 'interrupted', thread));
function remember(name, value) { mkdirSync(path.dirname(file(name)), { recursive: true }); writeFileSync(file(name), String(value)); }
function sinceFor(thread) {
  const saved = Number(readText(path.join('since', thread)));
  if (saved) return saved;
  const value = Date.now(); remember(path.join('since', thread), value); return value;
}

// The server-side refusals every networked verb shares (client.ts `explain`).
function connection() {
  if (scenario === 'unavailable') throw new CliError(`cannot reach OpenMausBot at ${SERVER}`, 5, 'check the server is running and the address is right (openmausbot doctor)');
  if (scenario === 'expired') throw new CliError('your sign-in to this server ended', 4, 'run `openmausbot login`');
  if (scenario === 'signed-out') throw new CliError('this server needs you signed in', 4, 'run `openmausbot login`');
  if (scenario === 'not-allowed') throw new CliError('not allowed: this session has chat access only', 5, 'sign in again with openmausbot login');
}

// context.ts resolveTarget: exactly one of positional, --bot, --channel, --thread.
function resolveTarget(first) {
  const named = [flags.bot, flags.channel, flags.thread, first].filter(value => typeof value === 'string' && value.trim());
  if (named.length !== 1) throw usage(named.length ? 'name exactly one bot or room' : 'a bot or room is required', `openmausbot ${verb} NAME, or --bot ID, --channel ID or --thread ID`);
  const task = typeof flags.task === 'string' && flags.task.trim() ? flags.task.trim() : undefined;
  if (flags.bot) return { type: 'bot', id: flags.bot.trim(), taskId: task };
  if (flags.channel) throw new CliError(`no such channel: ${flags.channel}`, 7, 'openmausbot bots and openmausbot channels list the ids');
  if (flags.thread) {
    const owner = readText(path.join('threads', flags.thread.trim()));
    const bot = BOTS.find(item => item.id === owner);
    if (!bot) throw usage(`no conversation with id ${flags.thread}`, 'run openmausbot bots or openmausbot channels');
    return { type: 'bot', id: bot.id, name: bot.name, taskId: flags.thread.trim() };
  }
  const wanted = first.trim();
  const bot = BOTS.find(item => item.id === wanted) || BOTS.find(item => item.name.toLowerCase() === wanted.toLowerCase());
  if (!bot) throw usage(`no bot or room named "${wanted}"`, 'run openmausbot bots or openmausbot channels for the names');
  return { type: 'bot', id: bot.id, name: bot.name, taskId: task };
}
function botFor(target) {
  const bot = BOTS.find(item => item.id === target.id);
  if (!bot) throw new CliError(`no such bot: ${target.id}`, 7, 'openmausbot bots and openmausbot channels list the ids');
  return bot;
}

const job = (thread, state, since, extra = {}) => ({ threadId: thread, state, version: `v${Date.now()}`, since, reason: extra.reason || `${state} now`, counts: {}, nodes: [{ id: 'root', threadId: thread, status: state === 'running' ? 'running' : state }], needsInput: [], ...extra });
function waitResult(bot, thread, since, brief, kind) {
  const base = { targetType: 'bot', targetId: bot.id, taskId: thread, target: { id: bot.id }, hasMore: false };
  const asked = [{ role: 'user', kind: 'text', text: brief || 'Brief' }];
  if (kind === 'completed') return { status: 'settled', state: 'completed', ...base, job: job(thread, 'completed', since, { reason: `${bot.name} finished` }), messages: [...asked, { role: 'bot', kind: 'text', text: REPLY, from: { id: bot.id, name: bot.name } }] };
  if (kind === 'needs-input') return { status: 'needs-user', state: 'needs-input', ...base, job: job(thread, 'needs-input', since, { needsInput: [{ botName: bot.name, question: 'Allow editing README.md?' }], nodes: [{ id: 'root', threadId: thread, status: 'needs_input' }] }), messages: asked };
  if (kind === 'timed-out') return { status: 'timed-out', state: 'timed-out', ...base, job: job(thread, 'running', since), messages: asked };
  if (kind === 'failed') return { status: 'settled', state: 'failed', ...base, job: job(thread, 'failed', since, { reason: 'the engine crashed', counts: { failed: 1 } }), messages: [...asked, { role: 'bot', kind: 'text', text: 'The run failed: the engine crashed.', from: { id: bot.id, name: bot.name } }] };
  if (kind === 'stopped') return { status: 'settled', state: 'failed', ...base, job: job(thread, 'failed', since, { reason: 'Stopped', counts: { cancelled: 1 }, nodes: [{ id: 'root', threadId: thread, status: 'cancelled' }] }), messages: asked };
  return { status: 'settled', state: 'idle', ...base, job: job(thread, 'idle', since, { reason: 'Nothing is running in this conversation' }), messages: [] };
}
const EXIT_FOR = { completed: 0, idle: 0, 'needs-input': 3, 'timed-out': 4 };
const exitFor = result => EXIT_FOR[result.state] ?? 1;

// Waits like wait_for_conversation: the outcome is decided once <dir>/hold is
// gone (or the thread was stopped), and --timeout ends it as timed-out.
async function outcome(thread, deadline, decide) {
  for (;;) {
    if (interrupted(thread)) return 'stopped';
    const held = dir && existsSync(file('hold'));
    const decided = held ? null : decide();
    if (decided) return decided;
    if (Date.now() >= deadline) return 'timed-out';
    await sleep(25);
  }
}

async function main() {
  const stdin = await readStdin();
  record(stdin);
  if (flags.version && !verb) { process.stdout.write(`openmausbot ${VERSION}\n`); return 0; }
  if (!verb) throw usage('a command is required', 'openmausbot help');
  const json = flags.json === true;
  if (!json) throw usage('the fake CLI only prints --json', 'pass --json');

  if (verb === 'doctor') {
    connection();
    out({ ok: true, health: { app: 'openmausbot', status: 'ok', endpoint: SERVER }, availableEngines: ['codex'], availableEngineCount: 1,
      instances: [{ instanceId: 'codex', snapshot: { state: 'available' } }],
      server: { version: VERSION, label: 'MausBot desktop', environmentId: 'env-fixture', capabilities: { jobs: true } },
      session: { kind: 'session', label: 'Bento Workspace', scopes: ['chat'], expiresAt: Date.now() + 20 * 86_400_000 },
      browser: null, problems: [], warnings: [] });
    return 0;
  }
  connection();
  if (verb === 'whoami') {
    out({ ok: true, url: SERVER, server: { label: 'MausBot desktop', environmentId: 'env-fixture' }, botShell: false, identity: { kind: 'saved', name: 'default' },
      session: { kind: 'session', label: 'Bento Workspace', scopes: ['chat'], expiresAt: Date.now() + 20 * 86_400_000 } });
    return 0;
  }
  if (verb === 'bots' || verb === 'bots list') { out({ bots: BOTS.map(bot => ({ ...bot, threadId: `t-current-${bot.id}`, tasks: [] })) }); return 0; }
  if (verb === 'bots get') {
    const wanted = args[0]?.trim();
    if (!wanted) throw usage('name a bot', 'openmausbot bots get NAME');
    const bot = BOTS.find(item => item.id === wanted) || BOTS.find(item => item.name.toLowerCase() === wanted.toLowerCase());
    if (!bot) throw usage(`no bot named "${wanted}"`, 'run openmausbot bots for the names');
    out({ ...bot, tasks: [], state: bot.busy ? 'working' : 'idle' }); return 0;
  }

  if (verb === 'interrupt') {
    const target = resolveTarget(args[0]); botFor(target);
    const thread = target.taskId || `t-current-${target.id}`;
    if (!flags['dry-run']) remember(path.join('interrupted', thread), Date.now());
    out({ success: true, targetType: 'bot', targetId: target.id, taskId: thread }); return 0;
  }

  if (verb === 'send' || verb === 'run') {
    const named = Boolean(flags.bot || flags.channel || flags.thread);
    const target = resolveTarget(named ? undefined : args[0]);
    const message = named ? args[0] : args[1];
    const text = message === '-' ? stdin : message ?? flags.text;
    if (typeof text !== 'string' || !text.trim()) throw usage('a message is required', `openmausbot ${verb} TARGET (TEXT | -)`);
    const bot = botFor(target);
    const deadline = Date.now() + duration(flags.timeout, '--timeout');
    const sendId = flags['send-id'] || `cli-${randomBytes(8).toString('hex')}`;
    const task = target.taskId || (verb === 'run' ? 'new' : 'current');
    const thread = task === 'new' ? threadOf(bot.id, sendId) : task === 'current' ? `t-current-${bot.id}` : task;
    remember(path.join('threads', thread), bot.id);
    const since = sinceFor(thread);
    if (scenario === 'lost' && verb === 'run' && !readText(path.join('lost', thread))) {
      // The first attempt for a send ID never answers (a lost response, no
      // progress line). A retry with the same send ID reuses the conversation.
      remember(path.join('lost', thread), process.pid);
      while (!existsSync(file('release-lost'))) await sleep(25);
      process.exit(137);
    }
    const started = { event: 'started', threadId: thread, target: { type: 'bot', id: bot.id, name: bot.name }, sendId, messageId: `m-${sendId}`, since };
    if (verb === 'send') { out({ success: true, botId: bot.id, taskId: thread, messageId: started.messageId, at: since, threadId: thread }); return 0; }
    progress(started);
    if (flags.wait === 'none') { out({ ok: true, exitCode: 0, threadId: thread, sendId, since, success: true, botId: bot.id, taskId: thread, messageId: started.messageId, at: since }); return 0; }
    progress({ event: 'job', threadId: thread, state: 'running', reason: 'working', counts: {} });
    // --on-input wait keeps waiting through an approval (reported on stderr)
    // until it is answered (<dir>/hold removed); at the deadline it exits 4
    // with the needs-input result, as the real CLI does.
    const waitThroughInput = scenario === 'approval' && flags['on-input'] === 'wait';
    if (waitThroughInput) progress({ event: 'job', threadId: thread, state: 'needs-input', reason: 'waiting on you', counts: {}, needsInput: [{ botName: bot.name, question: 'Allow editing README.md?' }] });
    let kind = scenario === 'approval' && !waitThroughInput ? 'needs-input' :
      await outcome(thread, deadline, () => scenario === 'cancel' ? null : ({ timeout: 'timed-out', failed: 'failed' }[scenario] || 'completed'));
    const inputTimeout = waitThroughInput && kind === 'timed-out';
    if (inputTimeout) kind = 'needs-input';
    const result = waitResult(bot, thread, since, text, kind);
    progress({ event: 'job', threadId: thread, state: result.job.state, reason: result.job.reason, counts: result.job.counts, ...(result.job.needsInput.length ? { needsInput: result.job.needsInput } : {}) });
    const exitCode = inputTimeout ? 4 : exitFor(result);
    const reply = [...result.messages].reverse().find(item => item.role === 'bot' && item.kind === 'text' && item.text.trim());
    out({ ...result, ok: exitCode === 0, exitCode, threadId: thread, ...(reply ? { reply: { text: reply.text, from: bot.name, files: ['notes.md'].filter(() => kind === 'completed') } } : {}), sendId, since });
    return exitCode;
  }

  if (verb === 'wait') {
    const target = resolveTarget(args[0]);
    const bot = botFor(target);
    const thread = target.taskId || `t-current-${bot.id}`;
    const since = flags.since !== undefined ? Number(flags.since) : sinceFor(thread);
    if (!Number.isInteger(since) || since < 0) throw usage('--since must be a whole number');
    const deadline = Date.now() + duration(flags.timeout, '--timeout');
    if (!readText(path.join('threads', thread))) { out(waitResult(bot, thread, since, '', 'idle')); return 0; }
    // The approval and timeout scenarios end well on a later wait; failed and
    // cancel keep their outcome.
    const kind = await outcome(thread, deadline, () => scenario === 'cancel' ? null : scenario === 'failed' ? 'failed' : 'completed');
    const result = waitResult(bot, thread, since, '', kind);
    progress({ event: 'job', threadId: thread, state: result.job.state, reason: result.job.reason, counts: result.job.counts });
    out(result);
    return exitFor(result);
  }
  if (verb === 'messages') { const target = resolveTarget(args[0]); botFor(target); out({ messages: [] }); return 0; }
  throw usage(`unknown command ${verb}`, 'openmausbot help');
}

main().then(code => { process.exitCode = code; }, error => {
  const exitCode = error instanceof CliError ? error.exitCode : 1;
  const body = { ok: false, error: error?.message || String(error), ...(error?.hint ? { hint: error.hint } : {}), exitCode };
  if (flags.json) out(body); else process.stderr.write(`error: ${body.error}\n`);
  process.exitCode = exitCode;
});
