// Independent renderer windows using one isolated service and one real shell PTY.
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createService } from '../server.mjs';
import { desktopAuth, launchBrowser } from './browser.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
await mkdir(path.join(root, '.cache'), { recursive: true });
const repo = await mkdtemp(path.join(root, '.cache/windows-ui-'));
const project = path.join(repo, 'Bento Development');
const other = path.join(repo, 'Other Project');
for (const folder of [project, other, path.join(repo, 'workspace'), path.join(repo, '.mrmak')]) await mkdir(folder);
await writeFile(path.join(repo, 'workspace/workspace.json'), '{"entities":[]}');

const chats = [
  ['plan', 'Design Plan', project, 'Bento Workspace', true],
  ['review', 'Implementation Review', project, 'Bento Workspace', true],
  ['archived', 'Archived Design', project, 'Bento Workspace', false],
  ['other', 'Unrelated Review', other, 'Other', true],
].map(([id, name, cwd, group, open], tabOrder) => ({
  id, name, cwd, group, open, tabOrder, agent: 'codex', nativeId: null, pinned: false, status: 'stopped',
  createdAt: '2026-11-25T08:00:00Z', updatedAt: '2026-11-25T08:00:00Z', cols: 80, rows: 24,
}));
await writeFile(path.join(repo, '.mrmak/sessions.json'), JSON.stringify(chats));

const native = [], errors = [];
const service = await createService({ repo, uiDir: path.join(root, 'dist'), native: event => native.push(event), mcpOptions: { home: repo, env: {} } });
let browser;
try {
  const shell = await service.sessions.create({ agent: 'shell', name: 'Project Terminal', cwd: project, group: 'Bento Workspace' });
  const shellProcess = service.sessions.get(shell.id).process;
  for (const id of ['plan', 'review', 'other']) {
    const item = service.sessions.get(id);
    item.status = 'running';
    item.process = { write() {}, resize() {}, kill() { item.process = null; } };
  }
  service.mobile.transcripts.read = async session => ({ supported: true, messages: [{
    id: 'answer-' + session.id, role: 'assistant', text: 'History for ' + session.name, at: '2026-11-25T08:05:00Z',
  }] });

  browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 720, height: 660 } });
  await desktopAuth(context, service.urls.chats);
  async function openPage(window, viewport) {
    const page = await context.newPage();
    if (viewport) await page.setViewportSize(viewport);
    page.on('pageerror', error => errors.push(error.message));
    const url = new URL('/?desktop=1&surface=chats', service.origin);
    url.searchParams.set('window', window);
    await page.goto(url.href);
    await expect(page.locator('.chat-tabs')).toBeVisible();
    return page;
  }
  const tab = (page, title) => page.getByRole('tab', { name: new RegExp('^' + title + ' ·') });
  const selected = page => page.locator('.chat-tab.selected .chat-tab-name');
  const groupChip = (page, title) => page.locator('.chat-tab-group[data-chat-group="' + title + '"] .chat-group-chip');
  const windows = () => native.filter(event => event.type === 'window' && event.action === 'new');
  const general = await openPage('chats');
  await tab(general, 'Unrelated Review').click();
  await expect(selected(general)).toHaveText('Unrelated Review');

  await groupChip(general, 'Bento Workspace').click({ button: 'right' });
  await general.getByRole('menuitem', { name: 'Open group in a new window' }).click();
  await expect.poll(() => windows().length).toBe(1);
  const groupLabel = windows()[0].window;
  const group = await openPage(groupLabel);
  await expect(group.locator('.chat-scope')).toHaveText('Bento Workspace');
  await expect(tab(group, 'Unrelated Review')).toHaveCount(0);

  await general.getByRole('button', { name: 'New Chats window' }).click();
  const picker = general.getByRole('dialog', { name: 'New Chats window' });
  await picker.getByLabel('Show in this window').selectOption('project:' + project);
  await picker.getByRole('button', { name: 'Open window' }).click();
  await expect.poll(() => windows().length).toBe(2);
  assert.notEqual(windows()[1].window, groupLabel);
  const folder = await openPage(windows()[1].window, { width: 440, height: 540 });
  await expect(folder.locator('.chat-scope')).toHaveText('Bento Development');
  await expect(tab(folder, 'Unrelated Review')).toHaveCount(0);
  await expect(tab(general, 'Unrelated Review')).toBeVisible();
  await folder.getByRole('button', { name: /^History/ }).click();
  await expect(folder.getByText('Archived Design', { exact: true })).toBeVisible();
  await expect(folder.getByText('Unrelated Review', { exact: true })).toHaveCount(0);
  await folder.getByRole('button', { name: 'Close History' }).click();

  await tab(group, 'Design Plan').click();
  await tab(folder, 'Implementation Review').click();
  await expect(selected(group)).toHaveText('Design Plan');
  await expect(selected(folder)).toHaveText('Implementation Review');
  await expect(selected(general)).toHaveText('Unrelated Review');

  await tab(folder, 'Design Plan').click();
  for (const page of [group, folder]) {
    await page.getByRole('button', { name: 'Conversation', exact: true }).click();
    await expect(page.getByText('History for Design Plan')).toBeVisible();
  }
  const draft = page => page.getByRole('combobox', { name: 'Message Codex' });
  await draft(group).fill('One shared draft');
  await expect(draft(folder)).toHaveValue('One shared draft');
  await draft(folder).fill('Updated in the project window');
  await expect(draft(group)).toHaveValue('Updated in the project window');
  await group.getByRole('button', { name: 'Terminal', exact: true }).click();
  await expect(draft(folder)).toHaveValue('Updated in the project window');
  await group.getByRole('button', { name: 'Conversation', exact: true }).click();
  await expect(draft(group)).toHaveValue('Updated in the project window');

  await groupChip(general, 'Bento Workspace').click({ button: 'right' });
  await general.getByRole('menuitem', { name: 'Rename group' }).click();
  const rename = general.getByRole('textbox', { name: 'English group name' });
  await rename.fill('Bento Project Group'); await rename.press('Enter');
  await expect(group.locator('.chat-scope')).toHaveText('Bento Project Group');
  await expect(folder.locator('.chat-scope')).toHaveText('Bento Development');
  await expect(draft(group)).toHaveValue('Updated in the project window');

  for (const page of [group, folder]) {
    await page.bringToFront();
    await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
    await tab(page, 'Project Terminal').click();
    await expect(selected(page)).toHaveText('Project Terminal');
    assert.equal(service.sessions.get(shell.id).process, shellProcess);
  }
  const begun = 'continuity-begun-' + shellProcess.pid;
  const finished = 'continuity-finished-' + shellProcess.pid;
  const windowsShell = 'Write-Output (\'continuity-\' + \'begun-' + shellProcess.pid + '\'); Start-Sleep -Seconds 3; Write-Output (\'continuity-\' + \'finished-' + shellProcess.pid + '\')';
  const unixShell = "printf '%s%s\\n' continuity- begun-" + shellProcess.pid + "; sleep 3; printf '%s%s\\n' continuity- finished-" + shellProcess.pid;
  service.sessions.input(shell.id, process.platform === 'win32' ? windowsShell : unixShell, { submit: true });
  for (const page of [group, folder]) await expect(page.locator('.xterm-rows')).toContainText(begun);

  await group.bringToFront();
  await expect.poll(() => group.evaluate(() => document.hasFocus())).toBe(true);
  assert.equal((await service.sessions.read(shell.id)).screen.includes(finished), false, 'close while the shell command is still running');
  await group.close();
  service.nativeMessage({ type: 'window-closed', window: groupLabel });
  await folder.bringToFront();
  await expect(folder.locator('.xterm-rows')).toContainText(finished);
  assert.equal(service.sessions.get(shell.id).open, true);
  assert.equal(service.sessions.get(shell.id).process, shellProcess);
  await expect(tab(general, 'Project Terminal')).toBeVisible();
  await expect(selected(general)).toHaveText('Unrelated Review');
  await tab(folder, 'Design Plan').click();
  await expect(draft(folder)).toHaveValue('Updated in the project window');
  await general.getByRole('button', { name: 'New Chats window' }).click();
  await general.getByRole('button', { name: 'Open window' }).click();
  await expect.poll(() => windows().length).toBe(3);
  const all = await openPage(windows()[2].window);
  await expect(tab(all, 'Unrelated Review')).toBeVisible();
  await expect(tab(all, 'Project Terminal')).toBeVisible();
  await expect(all.locator('.chat-scope')).toHaveCount(0);
  await expect(selected(general)).toHaveText('Unrelated Review');

  assert.deepEqual(errors, []);
  console.log('General Chats and two project views passed filtering, isolated navigation, shared drafts/history, rename, and completion of an in-flight command on the same PTY.');
} finally {
  await browser?.close();
  await service.close();
}
