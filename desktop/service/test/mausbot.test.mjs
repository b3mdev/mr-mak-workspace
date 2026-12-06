import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { MausBot } from '../integrations/mausbot.mjs';
import { createService } from '../server.mjs';

// The fake CLI follows the real OpenMausBot headless CLI (server/headless): see
// fixtures/fake-openmausbot.mjs for its scenarios and control files.
const FAKE = fileURLToPath(new URL('./fixtures/fake-openmausbot.mjs', import.meta.url));
const REPLY_HEADING = '# README review';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(check, { timeout = 15_000, what = 'condition' } = {}) {
  const deadline = Date.now() + timeout;
  let last;
  for (;;) {
    last = await check();
    if (last) return last;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await sleep(25);
  }
}

async function setup(t, { scenario = 'ok', options = {} } = {}) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'mrmak-mausbot-')));
  const stateDir = path.join(root, 'state'), fakeDir = path.join(root, 'fake');
  const project = path.join(root, 'project'), other = path.join(root, 'other project');
  await Promise.all([mkdir(stateDir), mkdir(fakeDir), mkdir(project), mkdir(other), mkdir(path.join(root, 'cli'))]);
  await writeFile(path.join(project, 'README.md'), '# Demo\n');
  // A wrapper bakes the fake's control directory into the CLI path, so the
  // fake is configured however the service passes its environment.
  const cli = path.join(root, 'cli', 'openmausbot.mjs');
  await writeFile(cli, `process.env.FAKE_MAUSBOT_DIR = ${JSON.stringify(fakeDir)};\nprocess.env.FAKE_MAUSBOT_SNAPSHOT = ${JSON.stringify(path.join(stateDir, 'mausbot', 'state.json'))};\nawait import(${JSON.stringify(pathToFileURL(FAKE).href)});\n`);
  const instances = [];
  const control = {
    root, stateDir, fakeDir, project, other, cli, instances,
    scenario: value => writeFile(path.join(fakeDir, 'scenario'), value),
    hold: () => writeFile(path.join(fakeDir, 'hold'), ''),
    release: () => rm(path.join(fakeDir, 'hold'), { force: true }),
    calls: async () => (await readFile(path.join(fakeDir, 'calls.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line)),
    stateFile: async () => JSON.parse(await readFile(path.join(stateDir, 'mausbot', 'state.json'), 'utf8')),
    async make(extra = {}) {
      const bot = new MausBot({ stateDir, cli, retryDelay: 50, waitTimeout: '30s', ...options, ...extra });
      instances.push(bot);
      return bot.init();
    },
    async ready(extra) {
      const bot = await control.make(extra);
      await bot.setEnabled(true);
      await bot.bind({ path: project, botId: 'bot-codex' });
      return bot;
    },
    job: async (bot, id, folder = project) => (await bot.project(folder)).jobs.find(job => job.id === id),
    waitFor: (bot, id, predicate, what, folder = project) => until(async () => { const job = await control.job(bot, id, folder); return job && predicate(job) ? job : null; }, { what }),
  };
  await control.scenario(scenario);
  t.after(async () => {
    await writeFile(path.join(fakeDir, 'release-lost'), '').catch(() => {});
    await control.release();
    for (const bot of instances) await bot.close();
    assert.equal(path.dirname(root), await realpath(os.tmpdir()));
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return control;
}
const flagOf = (call, name) => { const index = call.argv.indexOf(`--${name}`); return index >= 0 ? call.argv[index + 1] : undefined; };
const runs = calls => calls.filter(call => call.verb === 'run');

test('the integration is opt-in: while off, job and bind actions refuse with 409', async t => {
  const c = await setup(t);
  const bot = await c.make();
  const status = await bot.status();
  assert.equal(status.enabled, false);
  assert.ok(status.message);
  for (const action of [() => bot.bind({ path: c.project, botId: 'bot-codex' }), () => bot.createJob({ path: c.project, brief: 'Review', requestId: 'r1' }), () => bot.project(c.project), () => bot.bots()]) {
    await assert.rejects(action(), error => error.status === 409 && /\w/.test(error.message));
  }
  assert.equal(runs(await c.calls()).length, 0);
});

test('status reports a connected, signed-in CLI once enabled', async t => {
  const c = await setup(t);
  const bot = await c.make();
  const status = await bot.setEnabled(true);
  assert.equal(status.enabled, true); assert.equal(status.installed, true);
  assert.equal(status.connected, true); assert.equal(status.signedIn, true);
  assert.equal(status.code, 'ok');
  assert.ok('cliVersion' in status && 'server' in status);
});

test('binding validates the bot against the bot list', async t => {
  const c = await setup(t);
  const bot = await c.make(); await bot.setEnabled(true);
  assert.deepEqual((await bot.bots()).bots.map(item => item.id), ['bot-codex', 'bot-claude']);
  await assert.rejects(bot.bind({ path: c.project, botId: 'bot-missing' }), error => error.status >= 400 && error.status < 500);
  assert.equal((await bot.project(c.project)).binding, null);
  assert.deepEqual(await bot.bind({ path: c.project, botId: 'bot-codex' }), { botId: 'bot-codex', botName: 'Codex reviewer' });
  assert.deepEqual((await bot.project(c.project)).binding, { botId: 'bot-codex', botName: 'Codex reviewer' });
});

test('invalid project paths are rejected', async t => {
  const c = await setup(t);
  const bot = await c.ready();
  const missing = path.join(c.root, 'missing-project');
  const file = path.join(c.project, 'README.md');
  for (const value of [missing, file, '', '   ', null, 42, { path: c.project }]) {
    await assert.rejects(bot.bind({ path: value, botId: 'bot-codex' }), error => error.status === 400, `bind ${JSON.stringify(value)}`);
    await assert.rejects(bot.createJob({ path: value, brief: 'Review', requestId: `r-${JSON.stringify(value)}` }), error => error.status === 400, `job ${JSON.stringify(value)}`);
  }
  assert.equal(existsSync(missing), false);
  assert.equal(runs(await c.calls()).length, 0);
});

test('a brief reaches the CLI through stdin, persisted with its send ID before dispatch, and completes', async t => {
  const c = await setup(t);
  const bot = await c.ready();
  const events = []; bot.on('job', job => events.push(job.status));
  const brief = 'Review the README.\nKeep "quotes", $HOME, %PATH% & ação ✓ intact; --task current';
  const job = await bot.createJob({ path: c.project, brief, requestId: 'req-1' });
  assert.equal(job.status, 'queued'); assert.ok(job.sendId);
  const done = await c.waitFor(bot, job.id, item => item.status === 'completed', 'completion');
  assert.match(done.result, /^# README review/m);
  assert.equal(done.connection, 'ok');
  assert.ok(done.threadId); assert.ok(done.since);
  const [run] = runs(await c.calls());
  assert.equal(run.stdin, brief);
  assert.ok(run.argv.every(arg => !arg.includes('Review the README')), 'the brief must not appear in argv');
  assert.equal(flagOf(run, 'send-id'), job.sendId);
  // The state file already held the job with its send ID when the CLI started.
  const snapshot = JSON.parse(run.snapshot);
  assert.equal(snapshot.jobs.find(item => item.id === job.id)?.sendId, job.sendId);
  assert.equal(events[0], 'queued'); assert.equal(events.at(-1), 'completed');
  const saved = await c.stateFile();
  assert.equal(saved.jobs.find(item => item.id === job.id).status, 'completed');
});

test('the same requestId gives one job and one run, also when sent concurrently', async t => {
  const c = await setup(t);
  const bot = await c.ready();
  await c.hold();
  const [first, second] = await Promise.all([1, 2].map(() => bot.createJob({ path: c.project, brief: 'Review once', requestId: 'double-click' })));
  assert.equal(first.id, second.id);
  await until(async () => runs(await c.calls()).length >= 1, { what: 'the run call' });
  const again = await bot.createJob({ path: c.project, brief: 'Review once', requestId: 'double-click' });
  assert.equal(again.id, first.id);
  await c.release();
  await c.waitFor(bot, first.id, item => item.status === 'completed', 'completion');
  assert.equal((await bot.project(c.project)).jobs.length, 1);
  assert.equal(runs(await c.calls()).length, 1);
});

test('a restart resumes the recorded thread with wait --thread --since and shows the final status', async t => {
  const c = await setup(t);
  let bot = await c.ready();
  await c.hold();
  const job = await bot.createJob({ path: c.project, brief: 'Review then restart', requestId: 'restart' });
  const running = await c.waitFor(bot, job.id, item => item.threadId && item.since, 'the thread from the first progress line');
  assert.equal(running.status, 'running');
  await bot.close();
  bot = await c.make();
  await until(async () => (await c.calls()).some(call => call.verb === 'wait'), { what: 'a resumed wait' });
  const wait = (await c.calls()).find(call => call.verb === 'wait');
  assert.equal(flagOf(wait, 'thread'), running.threadId);
  assert.equal(flagOf(wait, 'since'), String(running.since));
  assert.ok(!wait.argv.includes('bot-codex') || wait.argv.indexOf('--bot') < 0, 'wait names exactly one target');
  await c.release();
  const done = await c.waitFor(bot, job.id, item => item.status === 'completed', 'completion after restart');
  assert.match(done.result, /README review/);
  assert.equal(runs(await c.calls()).length, 1, 'a resumed job is not sent again');
});

test('a lost run response is recovered with the same send ID and the same conversation', async t => {
  const c = await setup(t, { scenario: 'lost' });
  let bot = await c.ready();
  const job = await bot.createJob({ path: c.project, brief: 'Review with a lost response', requestId: 'lost' });
  await until(async () => runs(await c.calls()).length === 1, { what: 'the first run' });
  // Bento quits while the CLI never answered; the next start sends again.
  await bot.close();
  bot = await c.make();
  const done = await c.waitFor(bot, job.id, item => item.status === 'completed', 'completion after resend');
  const [first, second] = runs(await c.calls());
  assert.ok(second, 'the job is sent again after the restart');
  assert.equal(flagOf(second, 'send-id'), flagOf(first, 'send-id'));
  assert.equal(flagOf(second, 'send-id'), job.sendId);
  assert.equal(second.stdin, first.stdin);
  assert.ok(done.threadId);
  assert.equal(runs(await c.calls()).length, 2);
});

test('a retry after a dead CLI process reuses the send ID and thread', async t => {
  const c = await setup(t, { scenario: 'lost' });
  const bot = await c.ready();
  const job = await bot.createJob({ path: c.project, brief: 'Review, then the CLI dies', requestId: 'dead' });
  await until(async () => runs(await c.calls()).length === 1, { what: 'the first run' });
  await writeFile(path.join(c.fakeDir, 'release-lost'), '');
  await c.waitFor(bot, job.id, item => !['queued', 'running'].includes(item.status) || item.connection !== 'ok', 'the dead process to be noticed');
  const retried = await bot.retry(job.id);
  assert.equal(retried.id, job.id);
  const done = await c.waitFor(bot, job.id, item => item.status === 'completed', 'completion after retry');
  const [first, second] = runs(await c.calls());
  assert.equal(flagOf(second, 'send-id'), flagOf(first, 'send-id'));
  assert.ok(done.threadId);
});

test('a wait timeout keeps the job running with a timeout connection, then completes', async t => {
  const c = await setup(t, { scenario: 'timeout', options: { waitTimeout: '1s' } });
  const bot = await c.ready();
  await c.hold();
  const job = await bot.createJob({ path: c.project, brief: 'A long review', requestId: 'slow' });
  const slow = await c.waitFor(bot, job.id, item => item.connection === 'timeout', 'a timeout connection');
  assert.equal(slow.status, 'running');
  assert.ok(slow.message);
  await until(async () => (await c.calls()).some(call => call.verb === 'wait'), { what: 'a follow-up wait' });
  assert.equal((await c.job(bot, job.id)).status, 'running');
  await c.release();
  const done = await c.waitFor(bot, job.id, item => item.status === 'completed', 'completion after the timeout');
  assert.equal(done.connection, 'ok');
  assert.equal(runs(await c.calls()).length, 1);
});

test('unavailable and signed-out connections are distinct from failure and from each other', async t => {
  const c = await setup(t);
  const bot = await c.ready();
  const messages = {};
  for (const scenario of ['unavailable', 'expired', 'not-allowed']) {
    await c.scenario(scenario);
    const status = await bot.status();
    assert.equal(status.code, scenario === 'unavailable' ? 'unavailable' : 'signed-out', scenario);
    assert.equal(status.connected && status.signedIn, false, scenario);
    const job = await bot.createJob({ path: c.project, brief: `Review while ${scenario}`, requestId: scenario });
    const expected = scenario === 'unavailable' ? 'unavailable' : 'signed-out';
    const seen = await c.waitFor(bot, job.id, item => item.connection === expected, `${expected} for ${scenario}`);
    assert.notEqual(seen.status, 'failed', scenario);
    assert.ok(['queued', 'running'].includes(seen.status), scenario);
    assert.ok(seen.message, scenario);
    messages[scenario] = { status: status.message, job: seen.message };
  }
  assert.match(messages.unavailable.job, /reach/i);
  assert.match(messages.expired.job, /sign-in|login/i);
  assert.notEqual(messages.unavailable.job, messages.expired.job);
  assert.notEqual(messages.unavailable.status, messages.expired.status);
  // The connection comes back: the waiting jobs finish without being sent twice.
  await c.scenario('ok');
  const jobs = (await bot.project(c.project)).jobs;
  for (const job of jobs) await bot.retry(job.id);
  for (const job of jobs) await c.waitFor(bot, job.id, item => item.status === 'completed', `recovery of ${job.requestId}`);
  const sendIds = runs(await c.calls()).filter(call => call.scenario === 'ok').map(call => flagOf(call, 'send-id'));
  assert.deepEqual([...new Set(sendIds)].sort(), jobs.map(job => job.sendId).sort());
});

test('a failed run marks the job failed with a message', async t => {
  const c = await setup(t, { scenario: 'failed' });
  const bot = await c.ready();
  const job = await bot.createJob({ path: c.project, brief: 'Review and fail', requestId: 'fail' });
  const failed = await c.waitFor(bot, job.id, item => item.status === 'failed', 'failure');
  assert.equal(failed.connection, 'ok');
  assert.ok(failed.message);
  assert.equal(failed.result, null);
});

test('an approval request shows needs-attention, then the job completes', async t => {
  const c = await setup(t, { scenario: 'approval' });
  const bot = await c.ready();
  await c.hold();
  const job = await bot.createJob({ path: c.project, brief: 'Edit the README', requestId: 'approve' });
  const waiting = await c.waitFor(bot, job.id, item => item.status === 'needs-attention', 'needs-attention');
  assert.equal(waiting.connection, 'ok');
  assert.ok(waiting.message);
  await until(async () => (await c.calls()).some(call => call.verb === 'wait'), { what: 'watching continues' });
  assert.equal((await c.job(bot, job.id)).status, 'needs-attention');
  await c.release();
  const done = await c.waitFor(bot, job.id, item => item.status === 'completed', 'completion after approval');
  assert.match(done.result, /README review/);
});

test('cancel interrupts only that job\'s thread and confirms it', async t => {
  const c = await setup(t, { scenario: 'cancel' });
  const bot = await c.ready();
  await bot.bind({ path: c.other, botId: 'bot-codex' });
  const a = await bot.createJob({ path: c.project, brief: 'Job A', requestId: 'a' });
  const b = await bot.createJob({ path: c.other, brief: 'Job B', requestId: 'b' });
  const runningA = await c.waitFor(bot, a.id, item => item.threadId, 'thread A');
  const runningB = await c.waitFor(bot, b.id, item => item.threadId, 'thread B', c.other);
  assert.notEqual(runningA.threadId, runningB.threadId);
  const cancelled = await bot.cancel(a.id);
  assert.equal(cancelled.id, a.id);
  await c.waitFor(bot, a.id, item => item.status === 'cancelled', 'A cancelled');
  const interrupts = (await c.calls()).filter(call => call.verb === 'interrupt');
  assert.ok(interrupts.length >= 1);
  for (const call of interrupts) assert.equal(flagOf(call, 'thread'), runningA.threadId);
  // Confirmed with MausBot: a wait on A's thread ran after the interrupt.
  const after = (await c.calls()).filter(call => call.verb === 'wait' && call.at >= interrupts[0].at);
  assert.ok(after.some(call => flagOf(call, 'thread') === runningA.threadId));
  await sleep(200);
  assert.equal((await c.job(bot, b.id, c.other)).status, 'running');
  assert.equal(existsSync(path.join(c.fakeDir, 'interrupted', runningB.threadId)), false);
  await assert.rejects(bot.cancel(a.id), error => error.status === 409);
});

test('save result writes Markdown into the project and never overwrites', async t => {
  const c = await setup(t);
  const bot = await c.ready();
  const job = await bot.createJob({ path: c.project, brief: 'Review README', requestId: 'save' });
  await assert.rejects(bot.saveResult({ id: 'missing' }), error => error.status === 404);
  await c.waitFor(bot, job.id, item => item.status === 'completed', 'completion');
  const first = await bot.saveResult({ id: job.id });
  assert.equal(path.dirname(first.path), c.project);
  assert.match(first.name, /^mausbot-[a-z0-9-]+-\d{4}-\d{2}-\d{2}\.md$/);
  assert.match(await readFile(first.path, 'utf8'), /^# README review/);
  assert.equal((await c.job(bot, job.id)).savedPath, first.path);
  await writeFile(first.path, 'My own edits\n');
  const second = await bot.saveResult({ id: job.id });
  assert.notEqual(second.path, first.path);
  assert.match(second.name, /-2\.md$/);
  assert.equal(await readFile(first.path, 'utf8'), 'My own edits\n');
  const named = await bot.saveResult({ id: job.id, name: '../../escape' });
  assert.equal(path.dirname(named.path), c.project);
  assert.deepEqual((await readdir(c.root)).sort(), ['cli', 'fake', 'other project', 'project', 'state']);
});

test('unbind and disable keep the jobs and saved reports', async t => {
  const c = await setup(t);
  const bot = await c.ready();
  const job = await bot.createJob({ path: c.project, brief: 'Review README', requestId: 'keep' });
  await c.waitFor(bot, job.id, item => item.status === 'completed', 'completion');
  const saved = await bot.saveResult({ id: job.id });
  assert.deepEqual(await bot.unbind({ path: c.project }), { ok: true });
  const after = await bot.project(c.project);
  assert.equal(after.binding, null);
  assert.equal(after.jobs[0].id, job.id);
  assert.ok(existsSync(saved.path));
  await assert.rejects(bot.createJob({ path: c.project, brief: 'Another', requestId: 'unbound' }), error => error.status === 409);
  const status = await bot.setEnabled(false);
  assert.equal(status.enabled, false);
  assert.ok(existsSync(saved.path));
  await assert.rejects(bot.createJob({ path: c.project, brief: 'Another', requestId: 'off' }), error => error.status === 409);
  const state = await c.stateFile();
  assert.equal(state.enabled, false);
  assert.equal(state.jobs.find(item => item.id === job.id)?.savedPath, saved.path);
});

test('HTTP routes: authenticated, opt-in, one job for a double click, and broadcast-free errors', async t => {
  const c = await setup(t);
  const repo = path.join(c.root, 'repo');
  await mkdir(path.join(repo, 'ui'), { recursive: true }); await mkdir(path.join(repo, 'workspace'));
  await writeFile(path.join(repo, 'ui', 'index.html'), '<!doctype html><title>Test</title>');
  const previous = process.env.BENTO_MAUSBOT_CLI;
  process.env.BENTO_MAUSBOT_CLI = c.cli;
  let service;
  try { service = await createService({ repo, uiDir: path.join(repo, 'ui') }); }
  finally { if (previous === undefined) delete process.env.BENTO_MAUSBOT_CLI; else process.env.BENTO_MAUSBOT_CLI = previous; }
  t.after(() => service.close());
  const request = (route, body, extra = {}) => fetch(`${service.origin}/api${route}`, { method: body === undefined ? 'GET' : 'POST', headers: { Authorization: `Bearer ${service.token}`, Origin: service.origin, 'Content-Type': 'application/json', ...extra }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

  assert.equal((await request('/mausbot/status', undefined, { Authorization: '' })).status, 401);
  assert.equal((await (await request('/mausbot/status')).json()).enabled, false);
  for (const [route, body] of [['/mausbot/project/bind', { path: c.project, botId: 'bot-codex' }], ['/mausbot/jobs', { path: c.project, brief: 'x', requestId: 'r' }]]) {
    const response = await request(route, body);
    assert.equal(response.status, 409);
    assert.ok((await response.json()).error);
  }
  assert.equal((await (await request('/mausbot/enable', { enabled: true })).json()).enabled, true);
  assert.equal((await request('/mausbot/project/bind', { path: c.project, botId: 'nope' })).status, 404);
  assert.equal((await request('/mausbot/project/bind', { path: path.join(c.root, 'missing'), botId: 'bot-codex' })).status, 400);
  assert.deepEqual(await (await request('/mausbot/project/bind', { path: c.project, botId: 'bot-codex' })).json(), { botId: 'bot-codex', botName: 'Codex reviewer' });

  await c.hold();
  const responses = await Promise.all([1, 2].map(() => request('/mausbot/jobs', { path: c.project, brief: 'Review via HTTP', requestId: 'http-double' })));
  const jobs = await Promise.all(responses.map(response => response.json()));
  assert.deepEqual(responses.map(response => response.status), [200, 200]);
  assert.equal(jobs[0].id, jobs[1].id);
  await c.release();
  await until(async () => {
    const project = await (await request(`/mausbot/project?path=${encodeURIComponent(c.project)}`)).json();
    return project.jobs.length === 1 && project.jobs[0].status === 'completed';
  }, { what: 'the HTTP job to complete' });
  assert.equal(runs(await c.calls()).length, 1);
  const saved = await (await request('/mausbot/jobs/save', { id: jobs[0].id })).json();
  assert.equal(path.dirname(saved.path), c.project);
  assert.match(await readFile(saved.path, 'utf8'), new RegExp(`^${REPLY_HEADING}`));
});
