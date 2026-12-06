// No microphone, paid model request, native terminal or personal workspace is used.
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createService } from '../server.mjs';
import { launchBrowser } from './browser.mjs';
import { addNotificationChat, permission } from './notification-fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
await mkdir(path.join(root, '.cache'), { recursive: true });
const repo = await mkdtemp(path.join(root, '.cache/voice-ui-'));
await mkdir(path.join(repo, 'workspace'));
await writeFile(path.join(repo, 'workspace/workspace.json'), '{"entities":[]}');
await writeFile(path.join(repo, '.env'), 'OPENAI_API_KEY=fixture-only');
let externalEvents = [], refreshExternal = () => {};
const external = { id: 'synthetic-planner', enabled: true, snapshot: () => externalEvents,
  subscribe(refresh) { refreshExternal = refresh; return () => {}; } };
const nativeCalls = [];
const service = await createService({
  repo, uiDir: path.join(root, 'dist'), mcpOptions: { home: repo, env: {} }, notificationSources: [external],
  native(event) {
    nativeCalls.push(event);
    if (event.type === 'desktop-sidebar') service.nativeMessage({ ...event, available: true, docked: event.enabled });
  },
});
const originalFetch = globalThis.fetch;
globalThis.fetch = (url, options) => String(url) === 'https://api.openai.com/v1/live/sessions'
  ? Promise.resolve(Response.json({ session: { id: 'fixture-live-session' }, transport: { sdp: 'v=0\r\nanswer' } }, { status: 201 }))
  : originalFetch(url, options);
const requests = [];
let fail = false;
let stalled;
service.coordinator.ask = async data => {
  requests.push(data);
  const hanging = stalled && data.text === 'Stalled draft';
  if (hanging) {
    stalled.resolve();
    await new Promise(resolve => service.coordinator.run.signal.addEventListener('abort', resolve, { once: true }));
  }
  const result = fail ? 'Fixture request failed. Please retry.' : data.text === 'Long voice result' ? 'São Paulo 🐷 日本語 '.repeat(1000) : 'Fixture completed.';
  const operation = { ...data, at: new Date().toISOString(), status: hanging ? 'interrupted' : fail ? 'failed' : 'completed', result };
  service.coordinator.operations.set(data.id, operation);
  service.coordinator.emit('result', operation);
  return operation;
};
service.quick.ask = async () => null;
const imageBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvWQAAAAASUVORK5CYII=';
let browser;
try {
  browser = await launchBrowser();
  const context = await browser.newContext({ viewport: { width: 480, height: 690 } });
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.context().addInitScript(() => {
    window.fixtureMicRequests = 0;
    window.fixtureVoiceMode = 'deny';
    const originalSend = WebSocket.prototype.send;
    WebSocket.prototype.send = function (raw) {
      const event = JSON.parse(raw);
      if (event.type === 'auth') window.fixtureClientId = event.clientId;
      return originalSend.call(this, raw);
    };
    const playing = new WeakSet();
    Object.defineProperty(HTMLMediaElement.prototype, 'paused', { get() { return !playing.has(this); }, configurable: true });
    HTMLMediaElement.prototype.play = async function () { playing.add(this); };
    HTMLMediaElement.prototype.pause = function () { playing.delete(this); };
    window.AudioContext = class FixtureAudio {
      state = 'running';
      resume = async () => {};
      close = async () => {};
      createMediaStreamSource() { return { connect() {} }; }
      createAnalyser() { return { getFloatTimeDomainData(samples) { samples.fill(window.fixtureVoice.level || 0); } }; }
    };
    window.fixtureVoice = { track: null, channel: null, sent: [], emit(event) { this.channel?.onmessage?.({ data: JSON.stringify(event) }); } };
    // Patch the prototype: WebKit ignores an own-property override on navigator.mediaDevices.
    MediaDevices.prototype.getUserMedia = async () => {
      window.fixtureMicRequests++;
      if (window.fixtureVoiceMode === 'deny') throw new DOMException('Permission denied', 'NotAllowedError');
      const track = { enabled: true, stopped: false, stop() { this.stopped = true; } };
      window.fixtureVoice.track = track;
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    };
    window.RTCPeerConnection = class FixturePeer {
      constructor() {
        window.fixtureVoice.peer = this;
        this.iceGatheringState = 'complete';
        this.connectionState = 'new';
        this.localDescription = null;
        this.remoteDescription = null;
      }
      addTrack() {}
      addEventListener() {}
      removeEventListener() {}
      createDataChannel() {
        const channel = {
          readyState: 'open',
          onmessage: null,
          onclose: null,
          send(raw) { window.fixtureVoice.sent.push(JSON.parse(raw)); },
          close() { this.readyState = 'closed'; },
        };
        window.fixtureVoice.channel = channel;
        return channel;
      }
      async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' }; }
      async setLocalDescription(desc) { this.localDescription = desc; }
      async setRemoteDescription(desc) { this.remoteDescription = desc; this.connectionState = 'connected'; }
      close() { this.connectionState = 'closed'; }
    };
  });
  const chats = await context.newPage(), workspace = await context.newPage();
  await chats.goto(service.urls.chats); await workspace.goto(service.urls.workspace);
  for (const launcher of [chats, workspace]) {
    await launcher.getByRole('button', { name: 'Talk to Bento', exact: true }).click();
    assert.equal(await launcher.locator('.voice-panel').count(), 0);
    assert.equal(await launcher.evaluate(() => window.fixtureMicRequests || 0), 0);
  }
  assert.deepEqual(nativeCalls.filter(event => event.type === 'window'), [
    { type: 'window', action: 'show', window: 'talk', value: false },
    { type: 'window', action: 'show', window: 'talk', value: false },
  ]);

  await workspace.getByRole('button', { name: 'Open Chats', exact: true }).click();
  await expect.poll(() => nativeCalls.filter(event => event.type === 'window' && event.window === 'chats')).toEqual([
    { type: 'window', action: 'show', window: 'chats', value: false },
  ]);

  await page.goto(service.urls.talk);
  const panel = page.locator('.talk-panel');
  const mascot = panel.locator('header img.mak-logo');
  const assistantState = value => page.waitForFunction(value => document.querySelector('.talk-panel')?.dataset.assistantState === value, value);
  const capture = state => page.screenshot({ path: path.join(repo, state + '.png'), animations: 'disabled' });
  const voiceStatus = value => page.waitForFunction(value => document.querySelector('.talk-panel')?.dataset.voiceStatus === value, value);
  const waitForHandshake = () => page.waitForFunction(() => window.fixtureVoice.peer?.remoteDescription && window.fixtureVoice.channel?.readyState === 'open');
  const startVoice = page.getByRole('button', { name: 'Start voice', exact: true });
  const stopVoice = page.getByRole('button', { name: 'Stop voice', exact: true });
  await assistantState('idle');
  await capture('idle');
  assert.equal(await mascot.getAttribute('src'), '/assets/bento-icon-192.png');
  const showMascot = page.getByRole('checkbox', { name: 'Show mascot' });
  await showMascot.click(); await mascot.waitFor({ state: 'detached' });
  assert.equal(await showMascot.isChecked(), false);
  await showMascot.click();
  await expect(showMascot).toBeChecked();
  await mascot.waitFor({ state: 'visible' });

  await startVoice.click();
  await page.getByRole('alert').filter({ hasText: 'Permission denied' }).waitFor();
  assert.equal(await page.evaluate(() => window.fixtureMicRequests), 1);
  assert.equal(await page.locator('.voice-status-listening').count(), 0);
  await page.getByRole('button', { name: 'Dismiss voice error' }).click();

  await page.evaluate(() => { window.fixtureVoiceMode = 'allow'; });
  await startVoice.click(); await voiceStatus('connecting');
  await stopVoice.click(); await voiceStatus('off');

  await startVoice.click();
  await waitForHandshake();
  await page.evaluate(() => window.fixtureVoice.emit({ type: 'session.started' }));
  await assistantState('listening');
  assert.equal(await panel.locator('.voice-status-listening .voice-ear-svg').count(), 1);
  await capture('listening');
  await panel.getByText('Listening', { exact: true }).waitFor();
  const competingWindow = await context.newPage();
  await competingWindow.goto(service.urls.talk);
  await competingWindow.getByText('Voice is already in use in Talk to Bento.').waitFor();
  await competingWindow.waitForFunction(() => !!window.fixtureClientId && !document.querySelector('.desktop-offline'));
  assert.equal(await competingWindow.getByRole('button', { name: 'Start voice', exact: true }).isDisabled(), true);
  const claim = await fetch(service.origin + '/api/live/claim', {
    method: 'POST', headers: { Authorization: 'Bearer ' + service.token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ clientId: await competingWindow.evaluate(() => window.fixtureClientId), connectionId: 'second', contextRevision: 0 }),
  });
  assert.equal(claim.status, 409, 'the service refuses a second microphone lease');
  assert.equal(await competingWindow.evaluate(() => window.fixtureMicRequests), 0);
  await competingWindow.close(); await chats.close();
  assert.equal(await page.evaluate(() => window.fixtureVoice.track.stopped), false);

  await page.evaluate(() => {
    window.fixtureVoice.level = .1;
    window.fixtureVoice.peer.ontrack({ track: { kind: 'audio' }, streams: [new MediaStream()] });
  });
  await assistantState('speaking');
  await capture('speaking');
  await panel.getByText('Speaking', { exact: true }).waitFor();
  await page.evaluate(() => { window.fixtureVoice.level = 0; });
  await assistantState('listening');
  await stopVoice.click(); await voiceStatus('closing');
  assert.equal(await page.evaluate(() => window.fixtureVoice.track.enabled), false);
  assert.ok(await page.evaluate(() => window.fixtureVoice.sent.some(item => item.type === 'session.close')));
  await page.evaluate(() => window.fixtureVoice.emit({ type: 'session.closed' }));
  await voiceStatus('off');
  await assistantState('idle');
  await workspace.close();

  await page.evaluate(() => { window.fixtureMicRequests = 0; });
  const input = page.getByRole('textbox', { name: 'Message Bento Workspace' });
  const before = requests.length;
  await input.fill('First line'); await input.press('Shift+Enter'); await input.pressSequentially('Second line');
  assert.equal(await input.inputValue(), 'First line\nSecond line'); assert.equal(requests.length, before);
  await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true });
  assert.equal(requests.length, before);
  assert.equal(await input.inputValue(), 'First line\nSecond line');
  await input.press('Enter');
  await page.waitForFunction(() => document.querySelector('.voice-compose textarea')?.value === '');
  assert.equal(requests.at(-1).text, 'First line\nSecond line'); assert.equal(requests.length, before + 1);

  await input.fill('Review this screenshot');
  await input.evaluate((element, encoded) => {
    const bytes = Uint8Array.from(atob(encoded), value => value.charCodeAt(0));
    const clipboardData = new DataTransfer(); clipboardData.items.add(new File([bytes], 'Screenshot.png', { type: 'image/png' }));
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }));
  }, imageBase64);
  const attached = page.getByLabel('Attached images', { exact: true });
  await attached.locator('img').waitFor();
  await page.waitForFunction(() => !document.querySelector('.voice-compose button[type=submit]').disabled);
  await attached.getByRole('link').click(); await page.getByRole('dialog', { name: 'Image preview' }).waitFor();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await page.screenshot({ path: path.join(repo, 'composer.png') });
  fail = true;
  await input.press('Enter');
  await page.getByRole('alert').filter({ hasText: 'Fixture request failed' }).waitFor();
  assert.equal(await input.inputValue(), 'Review this screenshot'); assert.equal(await attached.locator('img').count(), 1);
  await page.getByRole('button', { name: 'Dismiss message error' }).click();
  fail = false; await input.press('Enter');
  await page.waitForFunction(() => document.querySelector('.voice-compose textarea')?.value === '');
  assert.equal(await attached.count(), 0);
  assert.equal(requests.at(-1).images.length, 1);
  const saved = requests.at(-1).images[0];
  assert.ok(saved.startsWith(path.join(repo, 'inbox/attachments') + path.sep));
  assert.deepEqual(await readFile(saved), Buffer.from(imageBase64, 'base64'));
  await page.getByLabel('Sent images', { exact: true }).last().locator('img').waitFor();

  await page.locator('input[type=file][aria-label="Choose images for Bento Workspace"]').setInputFiles({ name: 'Reference.png', mimeType: 'image/png', buffer: Buffer.from(imageBase64, 'base64') });
  await attached.locator('img').waitFor();
  await attached.getByRole('button', { name: /^Remove / }).click();
  assert.equal(await attached.count(), 0);
  stalled = Promise.withResolvers();
  await input.fill('Stalled draft'); await input.press('Enter');
  await stalled.promise;
  await assistantState('thinking');
  await capture('thinking');
  await panel.getByText('Thinking', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Stop request', exact: true }).click();
  await page.getByText('Coordinator stopped.', { exact: false }).waitFor();
  await input.waitFor({ state: 'visible' });
  assert.equal(await input.inputValue(), 'Stalled draft');
  assert.equal(await input.isEnabled(), true);
  stalled = null;

  await page.getByRole('button', { name: 'Start voice', exact: true }).click();
  await waitForHandshake();
  await page.evaluate(() => {
    window.fixtureVoice.sent = [];
    window.fixtureVoice.emit({ type: 'session.started' });
    window.fixtureVoice.emit({ type: 'session.input_transcript.delta', delta: 'Long voice result' });
    window.fixtureVoice.emit({ type: 'session.delegation.created', delegation: { id: 'large-result' } });
  });
  await page.waitForFunction(() => window.fixtureVoice.sent.some(item => item.type === 'session.commentary.append' && item.delegation_id === 'large-result'));
  const appends = await page.evaluate(() => window.fixtureVoice.sent.filter(item => item.type.endsWith('.append')).map(item => ({ bytes: new TextEncoder().encode(item.content).length, text: item.content })));
  assert.ok(appends.every(item => item.bytes <= 400));
  assert.ok(appends.some(item => item.text.startsWith('completed: São Paulo') && item.text.endsWith('…')));

  await page.getByRole('button', { name: 'Reset context', exact: true }).click();
  await page.getByText('Context reset.', { exact: false }).waitFor();
  assert.equal(await panel.getAttribute('data-voice-status'), 'off');
  assert.equal(await page.evaluate(() => window.fixtureVoice.track.stopped), true);
  assert.equal(await page.locator('.mak-exchange').filter({ hasText: 'Review this screenshot' }).count() > 0, true);

  await page.getByRole('button', { name: 'Local context', exact: true }).click();
  await page.getByRole('heading', { name: 'Computer', exact: true }).waitFor();
  await page.getByRole('heading', { name: 'Today', exact: true }).waitFor();
  await page.getByRole('heading', { name: 'User profile', exact: true }).waitFor();
  await page.screenshot({ path: path.join(repo, 'local-context.png') });

  await page.getByRole('button', { name: 'Conversation', exact: true }).click();
  await input.fill('Keep the assistant draft');
  await startVoice.click();
  await waitForHandshake();
  await page.evaluate(() => window.fixtureVoice.emit({ type: 'session.started' }));
  await assistantState('listening');
  await page.evaluate(() => window.dispatchEvent(new Event('mrmak-talk-hidden')));
  await voiceStatus('off');
  assert.equal(await page.evaluate(() => window.fixtureVoice.track.stopped), true);
  assert.equal(await input.inputValue(), 'Keep the assistant draft');
  await page.getByRole('button', { name: 'New conversation', exact: true }).click();
  await page.getByText('New conversation ready.').waitFor();
  assert.equal(await page.locator('.mak-exchange').count(), 0);
  assert.equal(await input.inputValue(), '');
  assert.equal(await page.locator('.previous-voice').count(), 0);
  // Keep one Live connection open while text and speech route two replies.
  const a = await addNotificationChat(service, 'codex', 'Atlas Colors');
  const b = await addNotificationChat(service, 'claude', 'Atlas Layout');
  await page.getByRole('button', { name: 'Start voice', exact: true }).click();
  await page.waitForFunction(() => window.fixtureVoice.channel?.readyState === 'open');
  await page.evaluate(() => {
    window.fixtureVoice.sent = [];
    window.fixtureVoice.emit({ type: 'session.started' });
  });
  const token = new URL(service.urls.workspace).searchParams.get('token');
  const bootstrap = () => fetch(service.origin + '/api/bootstrap', { headers: { Authorization: 'Bearer ' + token } }).then(response => response.json());
  const firstConversation = (await bootstrap()).coordinatorConversation;
  const callCount = requests.length;
  a.complete('question-a', 'Should I paint the border blue?');
  b.complete('result-b', 'The draft layout is ready.');
  externalEvents = [{ key: 'fixture-id', app: 'Synthetic Planner', title: 'Offline Render', kind: 'question' }];
  refreshExternal();
  const notificationLauncher = await context.newPage();
  await notificationLauncher.goto(service.urls.workspace);
  await notificationLauncher.waitForFunction(() => document.querySelector('.talk-workspace-launcher[aria-description="Pending notifications: 3"]'));
  const notificationPeer = await context.newPage();
  await notificationPeer.goto(service.urls.talk);
  const floatingNotifications = owner => owner.getByRole('button', { name: /^Notifications/ });
  await floatingNotifications(notificationPeer).click();
  await expect(notificationPeer.getByRole('region', { name: 'Notifications', exact: true })).toBeVisible();
  const openSettings = () => notificationLauncher.getByRole('button', { name: 'Toggle settings', exact: true }).click();
  await openSettings();
  await expect(notificationLauncher.getByText('The desktop sidebar is available in the Windows desktop app.')).toBeVisible();
  service.nativeMessage({ type: 'desktop-sidebar', available: true, enabled: false, side: 'left', docked: false });
  const enableSidebar = notificationLauncher.getByRole('checkbox', { name: /Show desktop sidebar/ });
  const sidebarSide = notificationLauncher.getByLabel('Side of screen');
  const unpin = page.getByRole('button', { name: 'Unpin desktop sidebar' });
  const micRequests = await page.evaluate(() => {
    window.fixturePeerBeforeDock = window.fixtureVoice.peer;
    window.fixtureClientBeforeDock = window.fixtureClientId;
    return window.fixtureMicRequests;
  });
  await expect(sidebarSide).toHaveValue('left');
  await enableSidebar.click();
  await expect(enableSidebar).toBeChecked();
  await expect(unpin).toBeVisible();
  await sidebarSide.selectOption('right');
  await expect(sidebarSide).toHaveValue('right');
  assert.deepEqual(nativeCalls.filter(event => event.type === 'desktop-sidebar').map(({ enabled, side }) => ({ enabled, side })), [
    { enabled: true, side: 'left' }, { enabled: true, side: 'right' },
  ]);
  await page.setViewportSize({ width: 360, height: 640 });
  await expect(stopVoice).toBeInViewport();
  const pinnedNotifications = page.getByRole('region', { name: 'Notifications', exact: true });
  await expect(pinnedNotifications.getByRole('heading', { name: /^Notifications/ })).toBeVisible();
  await expect(floatingNotifications(page)).toHaveCount(0);
  await expect(pinnedNotifications.getByRole('button', { name: /Atlas Colors.*Codex.*Agent question/ })).toBeVisible();
  await expect(notificationPeer.getByRole('button', { name: /Offline Render.*Synthetic Planner.*Read-only/ })).toBeVisible();
  assert.ok(await page.evaluate(() => {
    const conversation = document.querySelector('.voice-messages').getBoundingClientRect();
    const composer = document.querySelector('.voice-compose').getBoundingClientRect();
    const notifications = document.querySelector('.talk-sidebar-notifications').getBoundingClientRect();
    return conversation.height > 0 && notifications.top >= composer.bottom;
  }), 'the pinned notification center is below the visible conversation and composer');
  await page.screenshot({ path: path.join(repo, 'notifications.png') });
  assert.equal(await page.evaluate(() => window.fixtureVoice.sent.filter(item => item.type === 'session.commentary.append').length), 0);
  await page.getByRole('button', { name: /Atlas Colors.*Codex.*Agent question/ }).click();
  await page.getByText('Should I paint the border blue?', { exact: true }).waitFor();
  const command = async (text, expected) => {
    await input.fill(text); await input.press('Enter');
    await page.locator('.mak-exchange').last().getByText(expected, { exact: false }).waitFor();
    await page.waitForFunction(() => document.querySelector('.voice-compose textarea')?.value === '');
  };
  let voiceOffset = 0;
  const speak = async (text, id, expected) => {
    await page.evaluate(({ text, id, start }) => {
      window.fixtureVoice.emit({ type: 'session.input_transcript.delta', delta: text, start_ms: start });
      window.fixtureVoice.emit({ type: 'session.delegation.created', delegation: { id } });
    }, { text, id, start: voiceOffset += 2500 });
    await page.waitForFunction(({ id, expected }) => window.fixtureVoice.sent.some(item =>
      item.type === 'session.commentary.append' && item.delegation_id === id && item.content.includes(expected)), { id, expected });
  };
  await command('List notifications', '3 pending notifications');
  await speak('List notifications', 'fixture-list', 'Atlas Layout');
  await speak('Review notification Atlas', 'fixture-ambiguous', 'Which notification');
  await speak('Yes', 'fixture-no-selection', 'To reply');
  assert.deepEqual([a.writes, b.writes], [[], []]);
  await command('Review notification Atlas Colors', 'Atlas Colors · Codex');
  await command('Send reply to Atlas Colors: Use blue on the border.', 'Reply submitted to the terminal');
  assert.deepEqual(a.writes, ['\x1b[200~Use blue on the border.\x1b[201~', '\r']);
  assert.deepEqual(b.writes, []);

  b.complete('question-b', 'Should I align the title left?');
  await speak('Review notification Atlas Layout', 'fixture-review-b', 'Atlas Layout · Claude Code');
  await page.getByText('Should I align the title left?', { exact: true }).waitFor();
  assert.ok(await page.evaluate(() => window.fixtureVoice.sent.every(item => !item.content?.includes('Should I align'))));
  await speak('Send reply to Atlas Layout saying Align the title left.', 'fixture-send-b', 'Reply submitted to the terminal');
  await page.evaluate(() => window.fixtureVoice.emit({ type: 'session.delegation.created', delegation: { id: 'fixture-send-b' } }));
  assert.deepEqual(b.writes, ['\x1b[200~Align the title left.\x1b[201~', '\r']);
  assert.equal(a.writes.length, 2);

  await b.screen(permission);
  await notificationPeer.getByRole('button', { name: /Atlas Layout.*Manual attention/ }).waitFor();
  await speak('Review notification Atlas Layout', 'fixture-manual', 'Manual attention');
  await speak('Send reply to Atlas Layout saying Yes.', 'fixture-blocked', 'Manual attention');
  assert.equal(b.writes.length, 2);

  await pinnedNotifications.getByRole('button', { name: /Offline Render.*Read-only/ }).click();
  await page.locator('.mak-exchange').last().getByText('Offline Render · Synthetic Planner — external notice', { exact: false }).waitFor();
  await notificationPeer.getByRole('button', { name: /Offline Render.*Read-only/ }).waitFor({ state: 'detached' });
  assert.equal(await page.locator('.talk-panel').getAttribute('data-voice-status'), 'live');
  assert.equal(requests.length, callCount, 'notification commands are local');
  assert.deepEqual((await bootstrap()).coordinatorConversation, firstConversation);
  await page.waitForFunction(async token => {
    const response = await fetch('/api/bootstrap', { headers: { Authorization: 'Bearer ' + token } });
    const state = await response.json();
    return state.voiceHistory.some(history => history.captions.some(caption => caption.text === '[Notification reply]'));
  }, token);
  assert.ok(!(await readFile(path.join(repo, '.mrmak/voice-transcripts.json'), 'utf8')).includes('Align the title left.'));
  await page.evaluate(async token => {
    const response = await fetch('/api/settings', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ uiLanguage: 'pt-BR' }) });
    if (!response.ok) throw new Error('Could not change fixture interface language');
  }, token);
  await expect(notificationPeer.getByRole('region', { name: 'Notificações', exact: true })).toBeVisible();
  await expect(notificationLauncher.getByRole('button', { name: 'Abrir chats', exact: true })).toBeVisible();
  await speak('Liste as notificações', 'fixture-list-pt', 'atenção manual');
  await page.getByRole('button', { name: 'Desafixar barra lateral do desktop' }).click();
  await expect(page.locator('.talk-panel.desktop-sidebar')).toHaveCount(0);
  await expect(notificationPeer.getByRole('button', { name: /^Notificações/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(notificationPeer.locator('.talk-sidebar-notifications')).toHaveCount(0);
  await expect(notificationLauncher.getByRole('checkbox', { name: /Mostrar barra lateral do desktop/ })).not.toBeChecked();
  await expect(notificationLauncher.getByLabel('Lado da tela')).toHaveValue('right');
  assert.deepEqual(await page.evaluate(() => ({
    samePeer: window.fixtureVoice.peer === window.fixturePeerBeforeDock,
    sameClient: window.fixtureClientId === window.fixtureClientBeforeDock,
    micRequests: window.fixtureMicRequests,
  })), { samePeer: true, sameClient: true, micRequests });
  await notificationPeer.close();
  assert.deepEqual(errors, []);
  console.log('Talk to Bento: text, attachments, voice append limits, recovery, local context, conversation sync and notification replies passed.');
  console.log(`Screenshots: ${repo}`);
} finally { globalThis.fetch = originalFetch; await browser?.close(); await service.close(); }
