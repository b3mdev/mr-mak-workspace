#!/usr/bin/env node
// Phase 1 check of the MausBot integration (workspace/2026-12-05_mausbot-integration/plan.md).
// Drives an already signed-in `openmausbot` CLI against the local MausBot app and records the
// outcome in .mrmak/mausbot-verify/<date>.json (gitignored). It never signs in, approves cards
// or installs anything, and it never prints or stores tokens.
//
//   node scripts/mausbot-verify.mjs --bot "Bento Verify" --dry-run
//   node scripts/mausbot-verify.mjs --bot "Bento Verify" [--cli PATH] [--fixture DIR] [--approval]
//
// CLI: --cli PATH, else BENTO_MAUSBOT_CLI, else `openmausbot`. A .js/.mjs path (the fork's
// dist-server/openmausbot.js or the npm package's cli.js) runs with this Node; a .ts entry
// (server/openmausbot.ts in a source checkout with node_modules) runs with type stripping.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXIT_MEANING = {
  0: 'done',
  1: 'failed, stopped, stalled or answered no',
  2: 'bad command line or file',
  3: 'needs input: a question or approval card is waiting in MausBot',
  4: 'needs sign-in (for run/wait: timed out, work keeps running)',
  5: 'not allowed, unreachable, server too old or token refused',
  6: 'busy',
  7: 'not found',
  130: 'interrupted (work keeps running)',
};

const USAGE = `Usage: node scripts/mausbot-verify.mjs --bot NAME [options]
  --bot NAME        bot name or id to test (required unless --dry-run)
  --cli PATH        openmausbot CLI (default: BENTO_MAUSBOT_CLI or openmausbot)
  --fixture DIR     fixture folder for the bot (default: .mrmak/mausbot-verify/fixture)
  --timeout D       run timeout for the README review (default: 10m)
  --approval        also run a brief that needs an approval, then wait for your answer
  --approval-timeout D  how long to wait for your approval in MausBot (default: 15m)
  --skip-interrupt  skip the interrupt test
  --dry-run         print the planned commands and exit
  --help`;

function parseArgs(argv) {
  const opts = { timeout: '10m', approvalTimeout: '15m', approval: false, dryRun: false, skipInterrupt: false };
  const takes = { '--bot': 'bot', '--cli': 'cli', '--fixture': 'fixture', '--timeout': 'timeout', '--approval-timeout': 'approvalTimeout' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { console.log(USAGE); process.exit(0); }
    else if (arg === '--approval') opts.approval = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--skip-interrupt') opts.skipInterrupt = true;
    else if (takes[arg]) {
      if (i + 1 >= argv.length) fail(`${arg} needs a value`);
      opts[takes[arg]] = argv[++i];
    } else fail(`unknown argument: ${arg}\n${USAGE}`);
  }
  if (!opts.bot && !opts.dryRun) fail(`--bot is required\n${USAGE}`);
  opts.bot ??= '<BOT>';
  opts.cli ??= process.env.BENTO_MAUSBOT_CLI || 'openmausbot';
  opts.fixture = path.resolve(opts.fixture ?? path.join(root, '.mrmak', 'mausbot-verify', 'fixture'));
  return opts;
}

function fail(message) { console.error(message); process.exit(2); }

// How to start the CLI: [command, prefixArgs, useShell].
function resolveCli(cli) {
  const ext = path.extname(cli).toLowerCase();
  if (ext === '.js' || ext === '.mjs') return { command: process.execPath, prefix: [path.resolve(cli)], shell: false, entry: path.resolve(cli) };
  if (ext === '.ts') return { command: process.execPath, prefix: ['--experimental-strip-types', path.resolve(cli)], shell: false, entry: path.resolve(cli) };
  if (cli === 'openmausbot') {
    // Prefer the npm package's own entry over the Windows .cmd shim.
    const prefixes = [process.env.npm_config_prefix, process.env.APPDATA && path.join(process.env.APPDATA, 'npm')].filter(Boolean);
    for (const prefix of prefixes) {
      for (const candidate of [path.join(prefix, 'node_modules', 'openmausbot', 'cli.js'), path.join(prefix, 'lib', 'node_modules', 'openmausbot', 'cli.js')]) {
        if (existsSync(candidate)) return { command: process.execPath, prefix: [candidate], shell: false, entry: candidate };
      }
    }
  }
  // A bare name or a .cmd/.exe path. Shims need a shell on Windows; arguments are quoted below.
  return { command: cli, prefix: [], shell: process.platform === 'win32' && !/\.exe$/i.test(cli), entry: null };
}

const winQuote = value => (/^[\w\-.:\\/=@]+$/.test(value) ? value : `"${String(value).replace(/"/g, '""')}"`);
const display = (runner, args) => [runner.command, ...runner.prefix, ...args].map(winQuote).join(' ');

// Tokens never appear in the CLI's JSON by design; redact defensively anyway.
const SECRET_KEY = /token|secret|password|passwd|authorization|cookie|credential|api[-_]?key|session[-_]?key/i;
const SECRET_VALUE = /\b(eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}|(?:omb|sk|pk|ghp|gho|xox[abp])[-_][\w-]{16,}|[A-Za-z0-9+/_-]{40,}={0,2})\b/g;
function redact(value) {
  if (typeof value === 'string') return value.replace(SECRET_VALUE, '[redacted]');
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, SECRET_KEY.test(key) && typeof inner !== 'boolean' ? '[redacted]' : redact(inner)]));
  }
  return value;
}

function parseJson(text) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch { return null; }
}

function parseJsonLines(text) {
  return text.split(/\r?\n/).map(line => parseJson(line)).filter(Boolean);
}

const durationMs = text => {
  const match = /^(\d+)(s|m|h)?$/.exec(String(text).trim());
  if (!match) return 30 * 60_000;
  return Number(match[1]) * ({ s: 1000, m: 60_000, h: 3_600_000 }[match[2] ?? 's']);
};

class Runner {
  constructor(opts) {
    this.opts = opts;
    this.cli = resolveCli(opts.cli);
    this.steps = [];
  }

  plan(name, args, { stdin, note } = {}) {
    console.log(`\n# ${name}${note ? ` — ${note}` : ''}`);
    console.log(stdin === undefined ? display(this.cli, args) : `<brief on stdin> | ${display(this.cli, args)}`);
  }

  async exec(name, args, { stdin, killAfterMs = 5 * 60_000, env } = {}) {
    if (this.opts.dryRun) { this.plan(name, args, { stdin }); return null; }
    const startedAt = new Date().toISOString();
    process.stdout.write(`\n# ${name}\n  ${display(this.cli, args)}\n`);
    const spawnArgs = this.cli.shell ? [...this.cli.prefix, ...args].map(winQuote) : [...this.cli.prefix, ...args];
    const result = await new Promise(resolve => {
      let child;
      try {
        child = spawn(this.cli.command, spawnArgs, { shell: this.cli.shell, windowsHide: true, env: { ...process.env, ...env } });
      } catch (error) {
        resolve({ code: null, stdout: '', stderr: '', spawnError: error.message });
        return;
      }
      let stdout = '', stderr = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      const timer = setTimeout(() => child.kill(), killAfterMs);
      child.on('error', error => { clearTimeout(timer); resolve({ code: null, stdout, stderr, spawnError: error.message }); });
      child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
      if (stdin !== undefined) child.stdin.end(stdin); else child.stdin.end();
    });
    const json = parseJson(result.stdout);
    const progress = parseJsonLines(result.stderr);
    const step = {
      name,
      command: display(this.cli, args),
      startedAt,
      endedAt: new Date().toISOString(),
      exitCode: result.code,
      meaning: result.spawnError ? `could not start: ${result.spawnError}` : EXIT_MEANING[result.code] ?? 'unknown exit code',
      json: redact(json),
      progress: redact(progress.slice(0, 40)),
      ...(json ? {} : { stdoutText: redact(result.stdout.slice(0, 2000)) }),
      ...(progress.length || !result.stderr ? {} : { stderrText: redact(result.stderr.slice(0, 2000)) }),
    };
    this.steps.push(step);
    const summary = json?.error ? `${json.error}${json.hint ? ` (hint: ${json.hint})` : ''}` : json?.state ?? '';
    console.log(`  exit ${result.code} — ${step.meaning}${summary ? ` — ${redact(String(summary))}` : ''}`);
    return { ...step, rawJson: json, rawProgress: progress };
  }
}

// Field names come from server/headless/run.ts: the "started" progress line and the result carry
// threadId and since; the result has state, reply and reason. Other spellings are a fallback.
function threadOf(step) {
  if (!step) return { threadId: null, since: null };
  const docs = [...step.rawProgress, step.rawJson].filter(Boolean);
  let threadId = null, since = null;
  for (const doc of docs) {
    threadId ??= doc.threadId ?? doc.thread ?? doc.taskId ?? doc.conversationId ?? null;
    if (since === null && typeof doc.since === 'number') since = doc.since;
  }
  return { threadId, since };
}

function replyOf(json) {
  if (!json) return null;
  const candidates = [json.reply, json.finalReply, json.final?.text, json.result, json.text];
  const text = candidates.find(value => typeof value === 'string' && value.trim());
  return text ? text.slice(0, 4000) : null;
}

function classify(step) {
  if (!step) return 'planned';
  const state = step.rawJson?.state;
  if (step.exitCode === 0) return 'ok';
  if (step.exitCode === 3) return 'needs-input';
  if (step.exitCode === 4) return state === 'timed-out' || /time/i.test(step.rawJson?.error ?? '') ? 'timeout' : 'signed-out';
  if (step.exitCode === 5) return 'unavailable';
  if (step.exitCode === 1) return state ?? 'failed';
  return `exit-${step.exitCode}`;
}

function windowsVersion() {
  const info = { platform: process.platform, release: os.release(), version: os.version?.() ?? null, arch: os.arch() };
  if (process.platform === 'win32') {
    const ver = spawnSync('cmd.exe', ['/d', '/c', 'ver'], { encoding: 'latin1', windowsHide: true });
    const match = /(\d+\.\d+\.\d+\.\d+)/.exec(ver.stdout ?? '');
    info.build = match?.[1] ?? null;
  }
  return info;
}

function forkInfo(entry) {
  if (!entry) return null;
  const git = args => spawnSync('git', ['-C', path.dirname(entry), ...args], { encoding: 'utf8', windowsHide: true });
  const top = git(['rev-parse', '--show-toplevel']);
  if (top.status !== 0) return null;
  return {
    repo: top.stdout.trim(),
    commit: git(['rev-parse', 'HEAD']).stdout.trim() || null,
    describe: git(['describe', '--tags', '--always', '--dirty']).stdout.trim() || null,
    branch: git(['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim() || null,
  };
}

async function packageVersion(entry) {
  if (!entry) return null;
  for (let dir = path.dirname(entry); ; dir = path.dirname(dir)) {
    const file = path.join(dir, 'package.json');
    if (existsSync(file)) {
      try { const pkg = JSON.parse(await readFile(file, 'utf8')); if (pkg.name === 'openmausbot') return pkg.version ?? null; } catch { /* keep looking */ }
    }
    if (path.dirname(dir) === dir) return null;
  }
}

const FIXTURE_README = `# Tiny Notes

Tiny Notes is a small command-line note taker used only to test Bento's MausBot integration.

## Instal

Run \`npm install\` and then \`node notes.js add "buy milk"\`.

## Usage

- \`add TEXT\` adds a note
- \`list\` show all notes
- \`remove N\` removes note N.

Licence: see LICENSE (this file does not exist).
`;

function reviewBrief(fixture) {
  return `Bento Workspace verification (synthetic, safe to ignore).
Review the README.md in the folder ${fixture}. Read it only: do not edit, create or delete any file, do not run commands and do not use the desktop.
Reply with a short Markdown review: a one-line summary, then at most five bullet points naming concrete problems (typos, grammar, missing sections, broken references).`;
}

function slowBrief() {
  return `Bento Workspace interrupt test (synthetic). Do not edit files, run commands or use the desktop.
Write a numbered list from 1 to 400, one number per line, each followed by a different short sentence about the weather. Take your time.`;
}

function approvalBrief(fixture) {
  return `Bento Workspace approval test (synthetic).
Create a new file named APPROVAL-TEST.md in the folder ${fixture} containing the single line "approved through MausBot". Do not change any other file and do not use the desktop. Then reply "done".`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const r = new Runner(opts);
  const bot = opts.bot;
  const results = {
    tool: 'scripts/mausbot-verify.mjs',
    startedAt: new Date().toISOString(),
    windows: windowsVersion(),
    node: process.version,
    cli: { requested: opts.cli, entry: r.cli.entry, packageVersion: await packageVersion(r.cli.entry), versionOutput: null, fork: forkInfo(r.cli.entry) },
    bot,
    fixture: opts.fixture,
    outcomes: {},
    steps: r.steps,
  };

  if (opts.dryRun) {
    console.log(`Dry run. CLI: ${opts.cli}${r.cli.entry ? ` -> ${r.cli.entry}` : ''}\nFixture: ${opts.fixture} (README.md written there on a real run)`);
  }

  const version = await r.exec('CLI version', ['--version']);
  if (version) {
    results.cli.versionOutput = (version.json ? JSON.stringify(version.json) : version.stdoutText ?? '').trim().split(/\r?\n/)[0] || null;
    results.outcomes.version = version.exitCode === 0 ? 'ok' : classify(version);
  }

  const doctor = await r.exec('doctor', ['doctor', '--json']);
  const whoami = await r.exec('whoami', ['whoami', '--json']);
  const bots = await r.exec('bots', ['bots', '--json']);
  const botGet = await r.exec('bots get', ['bots', 'get', bot, '--json']);
  if (!opts.dryRun) {
    results.outcomes.doctor = classify(doctor);
    results.outcomes.whoami = classify(whoami);
    results.outcomes.bots = classify(bots);
    results.outcomes.botFound = botGet.exitCode === 0 ? 'ok' : classify(botGet);
    const detail = botGet.rawJson ?? {};
    const botRecord = detail.bot ?? detail;
    // `bots get` returns the bot record; the CLI prints approvals as approvalMode ?? (autoApprove ? auto : ask).
    const approval = botRecord.approvalMode ?? (typeof botRecord.autoApprove === 'boolean' ? (botRecord.autoApprove ? 'auto' : 'ask') : null);
    results.botSettings = redact({
      id: botRecord.id ?? null,
      name: botRecord.name ?? null,
      state: botRecord.state ?? null,
      approval,
      computer: botRecord.computer ?? botRecord.computerKind ?? null,
      model: botRecord.modelSelection?.model ?? null,
    });
    if (approval && approval !== 'ask') console.log(`  Warning: bot approvals are "${approval}". Set the bot to "Ask for approval" for this test.`);
    const blocking = [whoami, doctor].find(step => [4, 5].includes(step.exitCode));
    if (blocking || botGet.exitCode !== 0) {
      results.outcomes.stoppedEarly = blocking
        ? `${blocking.name}: exit ${blocking.exitCode} (${blocking.meaning})`
        : `bots get ${bot}: exit ${botGet.exitCode} (${botGet.meaning})`;
      return finish(results);
    }
  }

  // Sign-in distinction: a deliberately invalid token must produce 4 or 5, never 3.
  const probe = await r.exec('sign-in probe (invalid token)', ['whoami', '--json'], { env: { OPENMAUSBOT_TOKEN: 'bento-verify-invalid' } });
  if (probe) results.outcomes.signInProbe = { exitCode: probe.exitCode, class: classify(probe), distinctFromApproval: probe.exitCode !== 3 };

  if (!opts.dryRun) {
    await mkdir(opts.fixture, { recursive: true });
    const readme = path.join(opts.fixture, 'README.md');
    if (!existsSync(readme)) await writeFile(readme, FIXTURE_README);
  }

  const killAfter = durationMs(opts.timeout) + 2 * 60_000;
  const review = await r.exec('README review run', ['run', bot, '-', '--task', 'new', '--send-id', randomUUID(), '--title', 'Bento verify: README review',
    '--wait', 'job', '--on-input', 'exit', '--on-timeout', 'leave', '--timeout', opts.timeout, '--json'], { stdin: reviewBrief(opts.fixture), killAfterMs: killAfter });
  if (review) {
    const { threadId, since } = threadOf(review);
    results.outcomes.review = { class: classify(review), exitCode: review.exitCode, state: review.rawJson?.state ?? null, threadId, since, reply: replyOf(review.rawJson) };
    console.log(`  thread ${threadId ?? '?'}  since ${since ?? '?'}`);
    if (review.exitCode === 4 && classify(review) === 'timeout' && threadId) {
      console.log(`  The work keeps running. Resume with: wait --thread ${threadId}${since !== null ? ` --since ${since}` : ''}`);
    }
  }

  if (!opts.skipInterrupt) {
    const slow = await r.exec('interrupt test: start', ['run', bot, '-', '--task', 'new', '--send-id', randomUUID(), '--title', 'Bento verify: interrupt',
      '--wait', 'none', '--json'], { stdin: slowBrief() });
    const slowThread = slow ? threadOf(slow) : { threadId: '<THREAD>', since: '<SINCE>' };
    if (slow && !slowThread.threadId) {
      results.outcomes.interrupt = { class: 'no-thread', startExit: slow.exitCode };
    } else {
      if (!opts.dryRun) await new Promise(resolve => setTimeout(resolve, 8000));
      const stop = await r.exec('interrupt test: interrupt', ['interrupt', '--thread', String(slowThread.threadId), '--json']);
      const after = await r.exec('interrupt test: confirm', ['wait', '--thread', String(slowThread.threadId),
        ...(slowThread.since !== null ? ['--since', String(slowThread.since)] : []), '--timeout', '2m', '--on-input', 'exit', '--json'], { killAfterMs: 4 * 60_000 });
      if (stop) {
        results.outcomes.interrupt = {
          threadId: slowThread.threadId,
          interruptExit: stop.exitCode,
          interruptClass: classify(stop),
          confirmExit: after.exitCode,
          confirmState: after.rawJson?.state ?? null,
          confirmReason: after.rawJson?.reason ?? null,
        };
      }
    }
  }

  if (opts.approval) {
    const ask = await r.exec('approval test: run', ['run', bot, '-', '--task', 'new', '--send-id', randomUUID(), '--title', 'Bento verify: approval',
      '--wait', 'job', '--on-input', 'exit', '--on-timeout', 'leave', '--timeout', opts.timeout, '--json'], { stdin: approvalBrief(opts.fixture), killAfterMs: killAfter });
    const askThread = ask ? threadOf(ask) : { threadId: '<THREAD>', since: '<SINCE>' };
    let waited = null;
    if (opts.dryRun || ask.exitCode === 3) {
      if (!opts.dryRun) console.log('\n  >>> An approval card is waiting in MausBot. Approve or deny it there; this script waits. <<<');
      waited = await r.exec('approval test: wait for your answer', ['wait', '--thread', String(askThread.threadId),
        ...(askThread.since !== null ? ['--since', String(askThread.since)] : []), '--on-input', 'wait', '--timeout', opts.approvalTimeout, '--json'],
      { killAfterMs: durationMs(opts.approvalTimeout) + 2 * 60_000 });
    }
    if (ask) {
      results.outcomes.approval = {
        threadId: askThread.threadId,
        since: askThread.since,
        firstExit: ask.exitCode,
        reachedApproval: ask.exitCode === 3,
        firstClass: classify(ask),
        finalExit: waited?.exitCode ?? null,
        finalState: waited?.rawJson?.state ?? null,
        finalClass: waited ? classify(waited) : null,
        fileCreated: existsSync(path.join(opts.fixture, 'APPROVAL-TEST.md')),
        reply: replyOf(waited?.rawJson ?? ask.rawJson),
      };
      if (ask.exitCode !== 3) console.log(`  No approval was requested (exit ${ask.exitCode}). Check that the bot is set to "Ask for approval".`);
    }
  }

  if (opts.dryRun) {
    console.log(`\nResults would be written to ${path.join(root, '.mrmak', 'mausbot-verify', `${today()}.json`)}`);
    return;
  }
  return finish(results);
}

const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

async function finish(results) {
  results.endedAt = new Date().toISOString();
  const passed = results.outcomes.review?.class === 'ok'
    && (results.outcomes.interrupt ? results.outcomes.interrupt.interruptExit === 0 : true)
    && (results.outcomes.approval ? results.outcomes.approval.reachedApproval && results.outcomes.approval.finalExit !== null : true);
  results.passed = Boolean(passed);
  const dir = path.join(root, '.mrmak', 'mausbot-verify');
  await mkdir(dir, { recursive: true });
  let file = path.join(dir, `${today()}.json`);
  for (let n = 2; existsSync(file); n++) file = path.join(dir, `${today()}-${n}.json`);
  // The CLI block holds only local paths, versions and a Git commit, which the long-value rule would hide.
  const output = { ...redact(results), cli: results.cli };
  for (const step of output.steps) { delete step.rawJson; delete step.rawProgress; }
  await writeFile(file, `${JSON.stringify(output, null, 2)}\n`);
  console.log(`\nOutcomes: ${JSON.stringify(output.outcomes, null, 2)}`);
  console.log(`\n${results.passed ? 'PASSED' : 'NOT PASSED'} — results in ${path.relative(root, file)}`);
  process.exitCode = results.passed ? 0 : 1;
}

main().catch(error => { console.error(error?.stack ?? String(error)); process.exit(1); });
