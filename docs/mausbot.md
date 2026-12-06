# MausBot

**Delegate to MausBot** sends a written brief from a Bento project to one MausBot
bot, shows the job's status in the project and saves the bot's final Markdown
reply as a report in the project folder. Bento owns the project and the saved
report. MausBot owns the conversation, the approvals and the execution.

The integration is opt-in and Windows-first. It is off until you enable it, and
Bento runs normally without MausBot installed.

## How it works

Bento drives the `openmausbot` command line, the documented headless client of
the MausBot desktop app ([headless CLI reference](https://github.com/milind-soni/OpenMausBot/blob/main/docs/headless-cli.md)).

- Each project is bound to one bot. Bento shows the bot and the editable brief
  before sending, and passes the brief through standard input.
- Every request gets a send ID before it is dispatched. A retry, a double click
  or a lost response reuses that ID, so MausBot creates one conversation.
- Job state (project, bot, conversation, status) is kept in Bento's local
  runtime folder `.mrmak/`, outside Git and the Workspace registry. Bento resumes
  watching an unfinished job after a restart.
- Approval cards and questions appear in MausBot. Bento marks the job
  **Needs attention** and directs you there; it never answers a card.
- The MausBot sign-in stays in the CLI's own credential store. Bento never
  reads, prints or stores the token.

## Choose the CLI build

Use the published npm package `openmausbot` pinned to `0.1.197` for this review.
The development workflow below also supports a verified checkout of the
[b3mdev/OpenMausBot fork](https://github.com/b3mdev/OpenMausBot) on
`bento-integration`, once that branch is available to you. It assumes the fork
is cloned next to this repository at `..\OpenMausBot` with the fork as `origin`
and [milind-soni/OpenMausBot](https://github.com/milind-soni/OpenMausBot)
as `upstream`.

Pin by fork commit, not by npm version. Record the commit that passed the
[verification](#verify-the-connection) (the script writes it to its results),
and tag it in the fork, for example `bento-mausbot-2026-12-05`. The fork's
`package.json` version is not a reliable pin: upstream publishes almost daily,
and its release tags (such as `v0.1.197`) are not necessarily on the main line.

The CLI reports `--version` from the fork's `package.json`. Keep the fork close
to the version of the installed desktop app; `doctor` exits 5 when the server
is too old for the CLI.

### Build the CLI from the fork

Requirements: Node.js 24 or newer and pnpm 10 (the fork declares
`pnpm@10.33.0`; `corepack enable` provides it). In the fork folder:

```powershell
cd ..\OpenMausBot
git switch bento-integration
pnpm install --frozen-lockfile
pnpm build:server
node dist-server\openmausbot.js --version
```

`pnpm build:server` compiles the server and bundles the command into
`dist-server\openmausbot.js`, which runs without the fork's `node_modules`.
For a quick check from source after `pnpm install`, the unbundled entry
`server\openmausbot.ts` also runs with `node --experimental-strip-types`.

Point Bento at the build with the `BENTO_MAUSBOT_CLI` environment variable.
A `.js` or `.mjs` path runs with Bento's own Node:

```powershell
setx BENTO_MAUSBOT_CLI "C:\path\to\OpenMausBot\dist-server\openmausbot.js"
```

Restart Bento after `setx` so the service reads the new value. Without the
variable Bento runs `openmausbot` from `PATH`.

To use the npm package instead, pin an exact version:
`npm install -g openmausbot@0.1.197` (latest on 2026-12-05; it requires Node 24).

### Sync the fork with upstream

```powershell
cd ..\OpenMausBot
git fetch upstream
git switch bento-integration
git merge upstream/main
pnpm install --frozen-lockfile
pnpm build:server
```

Then run the [verification](#verify-the-connection) again before pointing
Bento at the new build, and push the branch and the new tag to `origin`. If a
merge changes `server/headless/` exit codes or JSON fields, check Bento's
adapter in `desktop/service/integrations/` before updating.

## Set up on Windows

1. **Install the desktop app.** Download `OpenMausBot-setup.exe` from the
   [latest release](https://github.com/milind-soni/OpenMausBot/releases/latest).
   It installs for the current user without administrator rights. The installer
   is unsigned, so SmartScreen shows "unknown publisher". Open MausBot and finish
   its own setup.
2. **Install the CLI.** Build it from the fork as described above, or install
   the pinned npm version.
3. **Sign in with a chat-only session.** With MausBot open, run:

   ```powershell
   node C:\path\to\OpenMausBot\dist-server\openmausbot.js login --scope chat --name bento
   ```

   (or `openmausbot login --scope chat --name bento`). MausBot shows a card with
   a short code. Check that it matches the terminal and press **Allow**. The
   session lasts 30 days and renews while it is used. `whoami` then reports
   "chat only". On Windows the session is stored under `%APPDATA%\openmausbot\`.
4. **Create a test bot.** In MausBot, create a Codex bot, for example
   `Bento Verify`. Set approvals to **Ask for approval**. Do not give it control
   of this computer's desktop. If the app lets you choose the bot's working
   folder, choose the fixture folder below.
5. **Prepare the fixture folder.** The verification uses
   `.mrmak\mausbot-verify\fixture` in this repository by default and writes a
   small README there. Use a dedicated folder, never a real project.

## Verify the connection

Preview the commands first. Nothing is sent:

```powershell
node scripts\mausbot-verify.mjs --bot "Bento Verify" --approval --dry-run
```

Then run it with MausBot open:

```powershell
$env:BENTO_MAUSBOT_CLI = "C:\path\to\OpenMausBot\dist-server\openmausbot.js"
node scripts\mausbot-verify.mjs --bot "Bento Verify" --approval
```

The script checks `doctor`, `whoami`, `bots` and the chosen bot, then:

- sends a synthetic README review brief and waits up to 10 minutes;
- starts a second throwaway conversation and interrupts it;
- checks that an invalid token produces a sign-in or access code, never an
  approval code;
- with `--approval`, sends a brief that needs approval. When the script says
  so, approve or deny the card in MausBot. The script then waits for the result.

Options: `--cli PATH`, `--fixture DIR`, `--timeout 10m`,
`--approval-timeout 15m` and `--skip-interrupt`. Results, with the Windows build,
the CLI version and fork commit, the outcomes and timestamps, are written to
`.mrmak\mausbot-verify\<date>.json`. The folder is ignored by Git, and the file
never contains a token.

## Use it in Bento

The project action arrives with phase 2 of the integration. Enable MausBot in Bento's settings, open a project and choose a bot for it.
**Delegate to MausBot** shows the bot and the brief before sending. The project
lists each job as queued, running, needs attention, completed, failed or
cancelled. **Cancel** interrupts only that job's conversation. **Save result**
writes the reply as `mausbot-<title>-<date>.md` in the project folder and opens
it in the Markdown preview; an existing file is never overwritten.

## Disconnect

- **In Bento:** turn the MausBot integration off, or unbind a project's bot.
  Saved reports are ordinary project files and stay. Job history stays in
  `.mrmak/` until you delete it.
- **In the CLI:** `openmausbot logout bento` ends that session on the MausBot
  side and removes it from this computer. You can also revoke it in MausBot.

## Troubleshooting

| Exit | Meaning | What to do |
| --- | --- | --- |
| 0 | Done | — |
| 1 | Failed, stopped, stalled, or answered no | Open the conversation in MausBot to see why. |
| 2 | Wrong command line or file | Check the CLI path and the bot name. |
| 3 | Waiting for an approval or an answer | Answer the card in MausBot. Bento shows **Needs attention**. |
| 4 | Needs sign-in; for `run` and `wait`, timed out | Run `login --scope chat --name bento` again. A timeout is not a failure: the work continues and Bento keeps watching. |
| 5 | Not allowed, unreachable, server too old, or token refused | Open MausBot. Update the app or rebuild the CLI. Sign in again if the session expired. |
| 6 | Busy | Wait for the bot's current work, or stop it in MausBot. |
| 7 | Not found | The bot or conversation no longer exists. Choose another bot. |
| 130 | Interrupted | The work keeps running in MausBot. |

Run `doctor --json` with the same CLI for a quick health check. Bento reports an
unavailable or expired connection separately from a failed job.
