import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { realpath, stat, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { expandHome, readJson, saveJson } from '../util.mjs';
import { isWindows, resolveCommand, terminateProcessTree } from '../platform.mjs';

// Opt-in bridge to the separately installed `openmausbot` CLI. MausBot owns the
// conversation, approvals and sign-in (its own credential store); Bento keeps
// only the job record and never reads or stores a token.
const ACTIVE = new Set(['queued', 'running', 'needs-attention']);
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const str = value => typeof value === 'string' && value.trim() ? value.trim() : null;
// The CLI should never print a token, but keep anything token-shaped out of the UI.
const clean = value => String(value || '').replace(/\b(?:Bearer\s+)?[A-Za-z0-9_\-.]{40,}\b/g, '[hidden]').slice(0, 600);
const pick = (doc, ...keys) => { for (const key of keys) { const value = key.split('.').reduce((item, part) => item?.[part], doc); if (value != null && value !== '') return value; } return null; };
const textOf = value => typeof value === 'string' ? value : str(value?.text) || str(value?.markdown) || str(value?.content) || null;
// Field names follow OpenMausBot server/headless (run.ts, commands.ts): `run` returns `reply.text`, `threadId` and
// `since`; `wait` returns the tool result as is (`taskId`, `state`, `job.since`, `messages`), so its final reply is
// the last bot text message.
const lastBotText = messages => Array.isArray(messages) ? [...messages].reverse().find(item => item?.role === 'bot' && item.kind === 'text' && str(item.text))?.text || null : null;
const replyOf = doc => textOf(pick(doc, 'reply')) || lastBotText(doc?.messages) || null;
const threadOf = doc => { const value = pick(doc, 'threadId', 'taskId'); return typeof value === 'string' && value ? value : null; };
const sinceOf = doc => { const value = Number(pick(doc, 'since', 'job.since')); return Number.isFinite(value) && value > 0 ? value : null; };
const errorOf = doc => [textOf(doc?.error) || (typeof doc?.message === 'string' ? doc.message : ''), str(doc?.hint)].filter(Boolean).join(' ');
const parseDoc = text => {
  const trimmed = String(text || '').trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch { /* Fall back to the last JSON line. */ }
  for (const line of trimmed.split(/\r?\n/).reverse()) { try { return JSON.parse(line); } catch { /* not JSON */ } }
  return null;
};
const slugify = value => String(value || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '') || 'result';
// Exit 4 is a sign-in error only when it comes as an error document ({ ok:false }); `run`/`wait` time out with a
// normal result whose state is timed-out. Exit 5 "not allowed: …" is a refused (expired or unscoped) sign-in.
const SIGN_IN = /sign.?in|login|not allowed|expired|refused|revoked|unscoped|token|scope|session/i;
const signInError = (code, doc) => (code === 4 && doc?.state !== 'timed-out') || (code === 5 && SIGN_IN.test(errorOf(doc)));

export class MausBot extends EventEmitter {
  constructor({ stateDir, cli = process.env.BENTO_MAUSBOT_CLI || 'openmausbot', spawnCli = spawn, now = () => Date.now(), waitTimeout = '5m', commandTimeout = 30_000, retryDelay = 5_000 } = {}) {
    super();
    Object.assign(this, { stateDir, cli, spawnCli, now, waitTimeout, commandTimeout, retryDelay });
    this.file = path.join(stateDir, 'mausbot', 'state.json');
    this.state = { enabled: false, bindings: {}, jobs: [] };
    this.monitors = new Map(); this.children = new Set(); this.timers = new Set(); this.cancelling = new Set(); this.resend = new Set(); this.attempts = new Map();
    this.creating = new Map();
    this.closed = false;
  }
  async init() {
    const saved = await readJson(this.file, {});
    this.state = { enabled: saved?.enabled === true, bindings: saved?.bindings && typeof saved.bindings === 'object' ? saved.bindings : {}, jobs: Array.isArray(saved?.jobs) ? saved.jobs.filter(job => job?.id) : [] };
    this.resume();
    return this;
  }
  resume() { if (this.state.enabled) for (const job of this.state.jobs) if (ACTIVE.has(job.status)) this.monitor(job); }
  async close() {
    this.closed = true;
    for (const timer of this.timers) { clearTimeout(timer.id); timer.resolve(); }
    await Promise.all([...this.children].map(child => terminateProcessTree(child.pid, { force: true }).catch(() => {})));
  }
  save() { return saveJson(this.file, this.state); }
  stamp() { return new Date(this.now()).toISOString(); }
  async update(job, patch) {
    Object.assign(job, patch, { updatedAt: this.stamp() });
    await this.save();
    this.emit('job', { ...job });
    return job;
  }
  requireEnabled() { if (!this.state.enabled) throw fail('MausBot is turned off. Turn it on in Settings to delegate work.', 409); }
  job(id) { const job = this.state.jobs.find(item => item.id === id); if (!job) throw fail('MausBot job not found.', 404); return job; }
  async projectPath(value) {
    if (typeof value !== 'string' || !value.trim()) throw fail('Choose a project folder.');
    let folder;
    try { folder = await realpath(path.resolve(expandHome(value.trim()))); } catch { throw fail('The project folder does not exist.'); }
    if (!(await stat(folder)).isDirectory()) throw fail('The project path is not a folder.');
    return folder;
  }
  binding(folder) {
    const key = Object.keys(this.state.bindings).find(item => isWindows ? item.toLowerCase() === folder.toLowerCase() : item === folder);
    return key ? { key, value: this.state.bindings[key] } : null;
  }

  // CLI ----------------------------------------------------------------------
  command() {
    const cli = this.cli;
    if (/\.[cm]?js$/i.test(cli)) return { file: process.execPath, prefix: [path.resolve(cli)] };
    const found = resolveCommand(/[\\/]/.test(cli) ? path.resolve(cli) : cli);
    if (!found) return null;
    if (isWindows && /\.(cmd|bat)$/i.test(found)) {
      // npm shims call node with a script beside them; run that script directly
      // so no shell parses the arguments.
      try {
        const target = /"%~?dp0%?\\([^"]+\.[cm]?js)"/i.exec(readFileSync(found, 'utf8'))?.[1];
        if (target) return { file: process.execPath, prefix: [path.join(path.dirname(found), target)] };
      } catch { /* fall through */ }
      return { file: process.env.ComSpec || 'cmd.exe', prefix: ['/d', '/s', '/c', `"${found}"`], verbatim: true };
    }
    return { file: found, prefix: [] };
  }
  exec(args, { input = '', timeout = this.commandTimeout, progress } = {}) {
    const command = this.command();
    if (!command) return Promise.resolve({ code: null, missing: true, doc: null });
    if (command.verbatim && args.some(arg => /["%!^&|<>\r\n]/.test(arg))) return Promise.resolve({ code: 2, doc: { error: 'Unsupported characters for the MausBot command.' } });
    const argv = [...command.prefix, ...(command.verbatim ? args.map(arg => `"${arg}"`) : args)];
    return new Promise(resolve => {
      let child, out = '', err = '', timedOut = false, done = false;
      const finish = (code, error) => {
        if (done) return; done = true; clearTimeout(timer); this.children.delete(child);
        resolve({ code: timedOut ? 'timeout' : code, missing: error?.code === 'ENOENT', error, doc: parseDoc(out), stdout: out });
      };
      const timer = setTimeout(() => { timedOut = true; terminateProcessTree(child?.pid, { force: true }).catch(() => {}); try { child?.kill(); } catch { /* gone */ } finish(null); }, timeout);
      try { child = this.spawnCli(command.file, argv, { stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true, windowsVerbatimArguments: !!command.verbatim, env: process.env }); }
      catch (error) { return finish(null, error); }
      this.children.add(child);
      child.on('error', error => finish(null, error));
      child.on('close', code => finish(code));
      child.stdout?.setEncoding('utf8'); child.stdout?.on('data', chunk => { if (out.length < 8 * 1024 * 1024) out += chunk; });
      child.stderr?.setEncoding('utf8'); child.stderr?.on('data', chunk => {
        err += chunk;
        for (let index; (index = err.indexOf('\n')) >= 0;) { const line = err.slice(0, index); err = err.slice(index + 1); const doc = parseDoc(line); if (doc && progress) progress(doc); }
        if (err.length > 64 * 1024) err = err.slice(-64 * 1024);
      });
      child.stdin?.on('error', () => {}); child.stdin?.end(input);
    });
  }
  pause(ms) {
    if (this.closed) return Promise.resolve();
    return new Promise(resolve => { const timer = { resolve }; timer.id = setTimeout(() => { this.timers.delete(timer); resolve(); }, ms); this.timers.add(timer); });
  }

  // Status, bots and bindings -------------------------------------------------
  async status() {
    const installed = !!this.command();
    const base = { enabled: this.state.enabled, installed, cliVersion: null, connected: false, signedIn: false, server: null };
    if (!this.state.enabled) return { ...base, code: 'disabled', message: 'MausBot is off. Turn it on to delegate project work.' };
    if (!installed) return { ...base, code: 'not-installed', message: 'Install the MausBot desktop app and its openmausbot CLI, then check again.' };
    const [result, versionRun] = await Promise.all([this.exec(['doctor', '--json', '--quiet']), this.exec(['--version'], { timeout: 10_000 })]);
    const doc = result.doc || {};
    // doctor --json: { ok, health: { app, endpoint }, server: { version, label }, session: { kind, scopes }, problems }.
    // `--version` prints plain text, not JSON.
    const endpoint = str(pick(doc, 'health.endpoint'));
    const info = { ...base, cliVersion: versionRun.code === 0 ? str(String(versionRun.stdout).split(/\r?\n/)[0])?.slice(0, 80) || null : null, server: endpoint ? clean(endpoint.replace(/\/\/[^@/]*@/, '//')) : null };
    const reason = clean(errorOf(doc) || (Array.isArray(doc.problems) ? doc.problems.join(' ') : ''));
    const connected = pick(doc, 'health.app') === 'openmausbot', signedIn = !!doc.session;
    const version = str(pick(doc, 'server.version'));
    if (result.missing) return { ...info, installed: false, code: 'not-installed', message: 'The openmausbot CLI could not be started.' };
    if (result.code === 0) return { ...info, connected: true, signedIn: true, code: 'ok', message: `Connected to MausBot${version ? ` ${version}` : ''}.` };
    if (signInError(result.code, doc)) return { ...info, connected: true, code: 'signed-out', message: reason || 'Sign in with `openmausbot login` to connect Bento to MausBot.' };
    if (result.code === 1 && connected) return { ...info, connected, signedIn, code: 'not-ready', message: reason || 'MausBot has no engine ready.' };
    if (result.code === 5) return { ...info, code: 'unavailable', message: reason || 'MausBot is not reachable. Open the MausBot app and try again.' };
    if (result.code === 'timeout') return { ...info, code: 'unavailable', message: 'MausBot did not answer in time.' };
    return { ...info, connected, signedIn, code: 'error', message: reason || `openmausbot doctor failed (${result.code}).` };
  }
  async setEnabled(enabled) {
    this.state.enabled = enabled === true;
    await this.save();
    this.resume();
    return this.status();
  }
  async bots() {
    this.requireEnabled();
    const result = await this.exec(['bots', '--json', '--quiet']);
    if (result.code !== 0) throw fail(this.connectionMessage(result), result.code === 4 || result.code === 5 ? 503 : 502);
    // bots --json is list_bots: { bots: [{ id, name, busy, activity, waitingForTeammates, … }] }.
    const list = Array.isArray(result.doc?.bots) ? result.doc.bots : [];
    const stateOf = bot => bot.activity === 'waiting-on-you' ? 'waiting-on-you' : bot.busy ? 'working' : bot.waitingForTeammates ? 'waiting-on-teammates' : 'idle';
    return { bots: list.filter(bot => typeof bot?.id === 'string' && bot.id).map(bot => ({ id: bot.id, name: str(bot.name) || bot.id, state: stateOf(bot) })) };
  }
  connectionMessage(result) {
    const reason = clean(errorOf(result.doc));
    if (result.missing) return 'The openmausbot CLI was not found. Install MausBot and its CLI.';
    if (result.code === 'timeout') return 'MausBot did not answer in time.';
    if (signInError(result.code, result.doc)) return reason || 'Sign in to MausBot again with `openmausbot login`.';
    if (result.code === 5) return reason || 'MausBot is not reachable. Open the MausBot app and try again.';
    return reason || `openmausbot failed (${result.code}).`;
  }
  async project(value) {
    this.requireEnabled();
    const folder = await this.projectPath(value);
    const key = isWindows ? folder.toLowerCase() : folder;
    const jobs = this.state.jobs.filter(job => (isWindows ? String(job.projectPath).toLowerCase() : job.projectPath) === key).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    return { binding: this.binding(folder)?.value || null, jobs };
  }
  async bind({ path: value, botId } = {}) {
    this.requireEnabled();
    const folder = await this.projectPath(value);
    if (!str(botId)) throw fail('Choose a MausBot bot.');
    const bot = (await this.bots()).bots.find(item => item.id === botId);
    if (!bot) throw fail('That MausBot bot is not available.', 404);
    const existing = this.binding(folder);
    if (existing) delete this.state.bindings[existing.key];
    this.state.bindings[folder] = { botId: bot.id, botName: bot.name || bot.id };
    await this.save();
    return this.state.bindings[folder];
  }
  async unbind({ path: value } = {}) {
    this.requireEnabled();
    const existing = this.binding(await this.projectPath(value));
    if (existing) { delete this.state.bindings[existing.key]; await this.save(); }
    return { ok: true };
  }

  // Jobs ----------------------------------------------------------------------
  async createJob({ path: value, brief, requestId } = {}) {
    this.requireEnabled();
    if (!str(requestId) || requestId.length > 200) throw fail('A request ID is required.');
    const pending = this.creating.get(requestId);
    if (pending) return pending;
    const repeated = this.state.jobs.find(job => job.requestId === requestId);
    if (repeated) return { ...repeated };

    const queued = this.queueJob(value, brief, requestId);
    this.creating.set(requestId, queued);
    try { return await queued; }
    finally { this.creating.delete(requestId); }
  }
  async queueJob(value, brief, requestId) {
    const folder = await this.projectPath(value);
    this.requireEnabled();
    const binding = this.binding(folder)?.value;
    if (!binding) throw fail('Choose a MausBot bot for this project first.', 409);
    if (!str(brief)) throw fail('Write a brief for MausBot.');
    if (brief.length > 100_000) throw fail('The brief is too long.', 413);
    const id = randomUUID(), at = this.stamp();
    const job = { id, requestId, projectPath: folder, botId: binding.botId, botName: binding.botName, sendId: `bento-${id}`, threadId: null, since: null, brief, status: 'queued', connection: 'ok', message: '', result: null, savedPath: null, createdAt: at, updatedAt: at };
    this.state.jobs.push(job);
    // Keep history bounded but never drop a job that is still in flight.
    const finished = this.state.jobs.filter(item => !ACTIVE.has(item.status));
    if (finished.length > 300) { const drop = new Set(finished.slice(0, finished.length - 300)); this.state.jobs = this.state.jobs.filter(item => !drop.has(item)); }
    try { await this.save(); } // persist the send ID before dispatch
    catch (error) {
      this.state.jobs = this.state.jobs.filter(item => item !== job);
      throw error;
    }
    const queued = { ...job };
    this.emit('job', queued);
    this.monitor(job);
    return queued;
  }
  async retry(id) {
    this.requireEnabled();
    const job = this.job(id);
    if (job.status === 'completed') throw fail('This job already finished.', 409);
    if (!ACTIVE.has(job.status)) { this.resend.add(job.id); await this.update(job, { status: 'queued', connection: 'ok', message: '', result: null }); }
    else { for (const timer of this.timers) if (timer.job === job.id) { clearTimeout(timer.id); this.timers.delete(timer); timer.resolve(); } this.attempts.delete(job.id); }
    this.monitor(job);
    return job;
  }
  async cancel(id) {
    this.requireEnabled();
    const job = this.job(id);
    if (!ACTIVE.has(job.status)) throw fail('This job is no longer running.', 409);
    if (!job.threadId) throw fail('MausBot has not opened the conversation for this job yet. Try again in a moment.', 409);
    this.cancelling.add(job.id);
    const interrupted = await this.exec(['interrupt', '--thread', job.threadId, '--json', '--quiet']);
    if (interrupted.code !== 0 && interrupted.code !== 7) {
      this.cancelling.delete(job.id);
      await this.connectionProblem(job, interrupted);
      throw fail(this.connectionMessage(interrupted), 502);
    }
    // Confirm the outcome with MausBot rather than assuming the interrupt worked.
    const confirm = await this.exec(this.waitArgs(job, '30s'), { timeout: 60_000 });
    if (confirm.code === 0 || confirm.code === 1) await this.settle(job, confirm);
    else if (confirm.code === 7 || interrupted.code === 7) await this.finish(job, 'cancelled', 'Cancelled in MausBot.');
    else await this.update(job, { message: 'Cancellation requested. Waiting for MausBot to confirm.' });
    return job;
  }
  async saveResult({ id, name } = {}) {
    this.requireEnabled();
    const job = this.job(id);
    if (job.status !== 'completed' || !job.result) throw fail('This job has no result to save yet.', 409);
    const folder = await this.projectPath(job.projectPath);
    const day = new Date(this.now()), date = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
    const base = `mausbot-${slugify(str(name)?.replace(/\.md$/i, '') || job.brief.split(/\r?\n/).find(line => line.trim()) || job.botName)}-${date}`;
    for (let index = 1; index < 1000; index++) {
      const file = path.join(folder, `${base}${index > 1 ? `-${index}` : ''}.md`);
      try { await writeFile(file, job.result.endsWith('\n') ? job.result : `${job.result}\n`, { flag: 'wx' }); }
      catch (error) { if (error.code === 'EEXIST') continue; throw error; }
      await this.update(job, { savedPath: file });
      return { path: file, name: path.basename(file) };
    }
    throw fail('Could not find a free file name for the result.', 409);
  }

  // Monitoring ----------------------------------------------------------------
  // A target is exactly one of TARGET/--bot/--thread: --thread alone names the bot that owns it.
  waitArgs(job, timeout = this.waitTimeout) { return ['wait', '--thread', job.threadId, ...(job.since ? ['--since', String(job.since)] : []), '--timeout', timeout, '--json', '--quiet']; }
  monitor(job) {
    if (this.monitors.has(job.id) || this.closed) return;
    const loop = (async () => {
      while (!this.closed && this.state.enabled && ACTIVE.has(job.status)) {
        let result;
        if (!job.threadId || this.resend.has(job.id)) {
          this.resend.delete(job.id);
          if (job.status === 'queued') await this.update(job, { status: 'running' });
          // No --quiet here: the first progress line ({ event: 'started', threadId, sendId, since }) names the
          // conversation, persisted at once so a restart resumes with `wait --thread --since`.
          result = await this.exec(['run', '--bot', job.botId, '-', '--task', job.threadId ? job.threadId : 'new', '--send-id', job.sendId, '--wait', 'job', '--on-input', 'exit', '--on-timeout', 'leave', '--timeout', this.waitTimeout, '--json'], {
            input: job.brief, timeout: this.processTimeout(),
            progress: doc => { const thread = threadOf(doc); if (doc.event === 'started' && thread && (!job.threadId || !job.since)) this.update(job, { threadId: job.threadId || thread, since: job.since || sinceOf(doc) }).catch(() => {}); },
          });
        } else result = await this.exec(this.waitArgs(job), { timeout: this.processTimeout() });
        if (this.closed) break;
        const delay = await this.settle(job, result);
        if (delay == null) break;
        if (delay > 0) await this.pausing(job, delay);
      }
    })().catch(error => this.update(job, { message: clean(error.message) }).catch(() => {})).finally(() => this.monitors.delete(job.id));
    this.monitors.set(job.id, loop);
  }
  pausing(job, ms) { const promise = this.pause(ms); for (const timer of this.timers) if (!timer.job) timer.job = job.id; return promise; }
  processTimeout() { const match = /^(\d+)(ms|s|m|h)?$/.exec(this.waitTimeout); const ms = match ? Number(match[1]) * { ms: 1, s: 1e3, m: 6e4, h: 36e5 }[match[2] || 's'] : 3e5; return ms + 60_000; }
  backoff(job) { const attempt = (this.attempts.get(job.id) || 0) + 1; this.attempts.set(job.id, attempt); return Math.min(300_000, this.retryDelay * 2 ** (attempt - 1)); }
  async finish(job, status, message, extra = {}) {
    this.cancelling.delete(job.id); this.attempts.delete(job.id);
    await this.update(job, { status, connection: 'ok', message, ...extra });
    return null;
  }
  async connectionProblem(job, result) {
    const reason = clean(errorOf(result.doc));
    const signedOut = signInError(result.code, result.doc);
    const patch = { connection: signedOut ? 'signed-out' : 'unavailable', message: this.connectionMessage(result) };
    if (result.code === 6) patch.message = reason || 'MausBot is busy. Bento will try again.';
    if (!job.threadId && job.status === 'running') patch.status = 'queued';
    await this.update(job, patch);
  }
  // Applies one run/wait outcome. Returns the delay before monitoring again, or null to stop.
  async settle(job, result) {
    if (!ACTIVE.has(job.status)) return null;
    const doc = result.doc && typeof result.doc === 'object' ? result.doc : {};
    const thread = threadOf(doc), since = sinceOf(doc);
    if ((thread && !job.threadId) || (since && !job.since)) await this.update(job, { threadId: job.threadId || thread, since: job.since || since });
    const state = str(doc.state), reason = clean(errorOf(doc) || (doc.ok === false ? '' : str(doc.reason) || str(pick(doc, 'job.reason')) || ''));
    if (result.missing) { await this.connectionProblem(job, result); return this.backoff(job); }
    if (result.code === 0 || result.code === 1) {
      const reply = replyOf(doc);
      if (state === 'completed' || (result.code === 0 && reply && !this.cancelling.has(job.id))) return this.finish(job, 'completed', '', { result: reply || '' });
      if (this.cancelling.has(job.id)) return this.finish(job, 'cancelled', 'Cancelled in MausBot.');
      // run ends `idle` (exit 1) when nobody took the message up; `wait` reports a finished job without a reply as idle (exit 0).
      return this.finish(job, 'failed', reason || (state === 'idle' ? 'MausBot finished without a reply.' : state === 'stalled' ? 'The MausBot job stalled.' : 'The MausBot job did not finish.'));
    }
    if (result.code === 3) {
      this.attempts.delete(job.id);
      const asks = Array.isArray(pick(doc, 'job.needsInput')) ? doc.job.needsInput.map(item => [str(item?.botName), str(item?.question)].filter(Boolean).join(' asks: ')).filter(Boolean) : [];
      await this.update(job, { status: 'needs-attention', connection: 'ok', message: clean(asks.join(' ')) || 'MausBot needs your approval or an answer. Respond in MausBot; Bento keeps watching.' });
      return Math.max(1_000, this.retryDelay * 2);
    }
    if (result.code === 'timeout' || (result.code === 4 && !signInError(4, doc))) {
      // Run and wait time out while the work continues in MausBot: keep watching.
      this.attempts.delete(job.id);
      await this.update(job, { status: job.threadId ? (job.status === 'needs-attention' ? 'needs-attention' : 'running') : job.status, connection: 'timeout', message: 'Still working in MausBot.' });
      return job.threadId ? 0 : this.backoff(job);
    }
    if ([4, 5, 6].includes(result.code)) { await this.connectionProblem(job, result); return this.backoff(job); }
    if (result.code === 7) return this.finish(job, 'failed', reason || 'MausBot could not find this bot or conversation.');
    return this.finish(job, 'failed', reason || `openmausbot failed (${result.code}).`);
  }
}
