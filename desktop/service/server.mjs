import http from 'node:http';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readFile, stat, realpath } from 'node:fs/promises';
import { watch } from 'node:fs';
import { WebSocketServer, WebSocket } from 'ws';
import { parse as parseEnv } from 'dotenv';
import { Sessions } from './sessions.mjs';
import { NotificationCenter, notificationCommand, notificationReplyCaption } from './notification-center.mjs';
import { blockingScreen, ManagedNotificationSource } from './notification-sources.mjs';
import { Coordinator, conversationOf, openChatArguments, revisionOf } from './coordinator.mjs';
import { Files, serveFile } from './files.mjs';
import { importFile, dragFiles, moveFile, recyclePath, MAX_FILE_BYTES } from './file-transfers.mjs';
import { inventory } from './agents.mjs';
import { Attachments, attachmentText, MAX_IMAGE_BYTES } from './attachments.mjs';
import { ContextLibrary, localClock } from './context.mjs';
import { groupLabel, taskTitle } from './titles.mjs';
import { defaultWorkerEffort, taskEffort, workerEfforts } from './effort.mjs';
import { Workspace, metadataPatch } from './workspace.mjs';
import { CardDocuments } from './card-documents.mjs';
import { QuickActions } from './quick-actions.mjs';
import { defaultVoiceStyle, voiceSession } from './voice-profile.mjs';
import { DesktopSidebar, NativeSettings } from './native-settings.mjs';
import { MausBot } from './integrations/mausbot.mjs';
import { McpInventory } from './mcp.mjs';
import { body, equalSecret, json, publicError, readJson, realFile, saveJson, secret } from './util.mjs';
import { ProjectAdapterRegistry } from './project-adapters/registry.mjs';
import { KnowledgeManager, MarkdownKnowledgeProvider } from './knowledge/providers.mjs';
import { IntegrationManager } from './integrations/manager.mjs';
import { TelegramIntegration } from './integrations/telegram.mjs';
import { watchTelegramWork, workReply } from './integrations/telegram-work.mjs';
import { telegramConversation } from './integrations/telegram-conversation.mjs';
import { MobileDictation } from './mobile-dictation.mjs';
import { MobileGateway } from './mobile.mjs';
import { ConversationTranscripts } from './mobile-transcript.mjs';
import { ConversationMedia } from './conversation-media.mjs';
import { ChatSkills } from './chat-skills.mjs';
import { localPath } from './local-path.mjs';
import { releaseConversation } from './conversation-transfer.mjs';
import { projectKey, recentProjects } from './recent-projects.mjs';
import { projectGallery } from './project-gallery.mjs';
import { DeviceNetwork } from './device-network.mjs';
import { tailscaleHttpsRequired } from './mobile-tailscale.mjs';
import { answerPrompt, readPrompt } from './terminal-prompt.mjs';
import { FileInsights, folderMap } from './file-insights.mjs';
import { applyChoice, liveStats, modelOptions, switchingModel } from './chat-models.mjs';
import { rewindToMessage } from './message-edit.mjs';
import { LocalReadAloud } from './local-read-aloud.mjs';
import { Handoffs } from './handoff.mjs';
import { chatCommands } from './chat-commands.mjs';
import { usageReader } from './agent-usage.mjs';
import { isThemePreference } from './appearance.mjs';
import { defaultUiLanguage, isUiLanguage, resolveUiLanguage } from './language.mjs';

const listen = server => new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)); });

export async function createService({ repo, uiDir, stateDir, networkStateDir, token = secret(), native = () => {}, restoreSessions = false, mcpOptions, mobileOptions, codexUsageQuery, chatSkillOptions, notificationSources, telegramOptions }) {
  repo = await realpath(repo);
  stateDir ||= path.join(repo, '.mrmak');
  const dictation = mobileOptions?.dictation || new MobileDictation(repo);
  const files = new Files(repo);
  const attachments = new Attachments(repo);
  const library = new ContextLibrary(repo);
  const knowledgeSources = await readJson(path.join(stateDir, 'knowledge-sources.json'), []);
  const knowledgeProviders = (Array.isArray(knowledgeSources) ? knowledgeSources : []).filter(item => typeof item?.root === 'string').map(item => new MarkdownKnowledgeProvider(item.root, { id: item.id, label: item.label }));
  const knowledge = new KnowledgeManager(library, knowledgeProviders);
  const projects = new ProjectAdapterRegistry();
  const integrations = await new IntegrationManager(stateDir).init();
  const mausbot = new MausBot({ stateDir });
  const mcp = new McpInventory(repo, mcpOptions);
  const chatSkills = new ChatSkills({ ...mcpOptions, ...chatSkillOptions });
  const sessions = await new Sessions(repo, stateDir, { chatSkills }).init();
  const readUsage = usageReader(repo, stateDir, () => sessions.items.values(), codexUsageQuery);
  const transcripts = new ConversationTranscripts();
  const fileInsights = new FileInsights();
  const conversationMedia = new ConversationMedia();
  const readAloud = mobileOptions?.readAloud || new LocalReadAloud(repo);
  const environment = parseEnv(await readFile(path.join(repo, '.env'), 'utf8').catch(() => ''));
  const settingsPath = path.join(stateDir, 'settings.json');
  const savedSettings = await readJson(settingsPath, null);
  let settings = { defaultAgent: 'codex', defaultBypass: false, defaultEffort: defaultWorkerEffort, coordinatorModel: environment.MRMAK_COORDINATOR_MODEL?.trim() || null, terminalFontSize: 13, terminalAppearance: 'original', workspaceTheme: 'dark', uiLanguage: defaultUiLanguage, coordinatorEffort: 'medium', voiceName: 'cedar', voiceStyle: defaultVoiceStyle, handoffAfter: 40, handoffAt: savedSettings?.handoffAfter === 0 ? 0 : 70, groupTabsByProject: false, projectOrder: [], systemEvents: 'compact', ...savedSettings };
  settings.uiLanguage = resolveUiLanguage(settings.uiLanguage);
  if (settings.groupTabsByProject === true) {
    await sessions.groupByProject(settings.projectOrder);
    settings.groupTabsByProject = false;
    await saveJson(settingsPath, settings);
  }
  if (await dictation.initializeProvider?.(settings, savedSettings !== null)) await saveJson(settingsPath, settings);
  dictation.providerChoice = () => settings.transcribeProvider || null;
  const chooseDictation = async provider => {
    if (!['local', 'openai', 'openrouter', 'off'].includes(provider)) throw Object.assign(new Error('Choose a supported speech-to-text provider.'), { status: 400 });
    settings.transcribeProvider = provider; await saveSettings();
    const info = await dictation.status();
    broadcast('settings', { settings }); broadcast('dictation', { dictation: info });
    mobile?.broadcast({ type: 'dictation', dictation: info });
    return info;
  };
  const chooseLanguage = async language => {
    if (!isUiLanguage(language)) throw Object.assign(new Error('Choose a supported interface language.'), { status: 400 });
    settings.uiLanguage = language; await saveSettings();
    broadcast('settings', { settings });
    mobile?.broadcast({ type: 'language', uiLanguage: settings.uiLanguage });
    return { uiLanguage: settings.uiLanguage };
  };
  const projectList = () => recentProjects({ repo, sessions: sessions.list(), pinned: settings.pinnedProjects || [] });
  let selectedId = sessions.active().some(item => item.id === settings.selectedId) ? settings.selectedId : sessions.active()[0]?.id || null;
  // Each launch starts at the project home. The current route only matters to
  // the live Workspace and is reported again when its window connects.
  delete settings.workspaceRoute;
  let workspaceRoute = null;
  let settingsTimer;
  let settingsSave = Promise.resolve();
  const saveSettings = () => { settingsSave = settingsSave.catch(() => {}).then(() => saveJson(settingsPath, settings)); return settingsSave; };
  const scheduleSettings = () => { clearTimeout(settingsTimer); settingsTimer = setTimeout(() => saveSettings().catch(() => {}), 500); };
  const transcriptPath = path.join(stateDir, 'voice-transcripts.json');
  const conversationPath = path.join(stateDir, 'coordinator-conversation.json');
  const savedConversation = await readJson(conversationPath, {});
  let coordinatorConversation = { conversationId: conversationOf(savedConversation || {}), contextRevision: revisionOf(savedConversation || {}) };
  let voiceHistory = await readJson(transcriptPath, []);
  let transcriptSave = Promise.resolve();
  let voiceOwner = null;
  let voiceConnection = null;
  let closing = false;
  const clients = new Set();
  const chatWindows = new Map();
  const chatWindow = label => label === 'chats' || chatWindows.has(label);
  const scopeFor = label => chatWindows.get(label) || null;
  const voiceClient = id => typeof id === 'string' && [...clients].some(ws => ws.clientId === id && ws.surface === 'talk');
  let mobile;
  const notices = [];
  const send = (ws, type, value) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type, ...value })); };
  const broadcast = (type, value) => { for (const ws of clients) send(ws, type, value); };
  const nativeSettings = new NativeSettings(native, value => broadcast('native-settings', value));
  const sidebar = new DesktopSidebar(native, value => broadcast('desktop-sidebar', { sidebar: value }));
  const show = (window, extra = {}) => { native({ type: 'window', action: 'show', window }); broadcast('navigate', { window, ...extra }); };
  const select = id => {
    if (selectedId === id) return;
    selectedId = id; settings.selectedId = id; scheduleSettings();
    for (const ws of clients) if (ws.surface !== 'chats') send(ws, 'selection', { selectedId });
  };
  const focus = id => { sessions.get(id); select(id); show('chats', { sessionId: id }); return { selectedId: id }; };
  const registry = async () => readJson(path.join(repo, 'workspace', 'workspace.json'), { entities: [] });
  let galleryLoad;
  const loadGallery = () => galleryLoad ??= registry().then(({ entities }) => projectGallery({
    repo, entities: Array.isArray(entities) ? entities.filter(item => item && typeof item === 'object') : [],
    sessions: sessions.list(), pinned: settings.pinnedProjects || [], files,
  })).finally(() => { galleryLoad = undefined; });
  const workspace = new Workspace(repo, () => broadcast('workspace-changed', {}));
  const cards = new CardDocuments(workspace);
  const history = query => sessions.list().filter(item => !query || `${item.name} ${item.agent} ${item.cwd} ${item.preview || ''}`.normalize('NFC').toLowerCase().includes(query.normalize('NFC').toLowerCase())).sort((a, b) => Number(b.pinned) - Number(a.pinned) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
  const closeChat = async id => {
    await sessions.remove(id);
    if (selectedId === id) select(sessions.active()[0]?.id || null);
    return { closed: true, savedInHistory: true };
  };
  const handoffs = new Handoffs({ repo, sessions, transcripts, opened: id => focus(id), changed: (id, handoff) => broadcast('handoff', { id, handoff }) });
  const attach = async (id, paths, coordinator = false) => {
    const session = sessions.get(id);
    const verified = await attachments.paths(paths);
    sessions.input(id, attachmentText(verified, session.agent), { coordinator, submit: false });
    return { attached: verified, submitted: false };
  };
  const notifications = await new NotificationCenter({
    managed: new ManagedNotificationSource(sessions, async (session, id) => {
      const transcript = await transcripts.read(session);
      const last = transcript.messages?.at(-1);
      return last?.role === 'assistant' && last.id === id ? last.text : '';
    }),
    sources: notificationSources, stateDir, settings: () => settings, revision: () => coordinatorConversation.contextRevision,
    changed: items => broadcast('notifications', { notifications: items }),
  }).init();
  const coordinator = await new Coordinator({
    repo, stateDir, settings: () => settings,
    context: revision => ({
      workspace: repo, day: localClock(), workspaceRoute,
      recentRequests: operations().filter(item => revisionOf(item) === revision && item.status === 'completed').slice(-2)
        .map(({ text, result }) => ({ text: text?.slice(0, 400), result: result?.slice(0, 600) })),
    }),
    execute: async (name, args, operationId, requestText) => {
      const latestRequest = requestText || coordinator.operations.get(operationId)?.text || '';
      if (['reopen_chat', 'send_to_chat', 'attach_files'].includes(name)) {
        const target = sessions.get(args.id);
        if (target.agent === 'shell') throw new Error('Use the local shell directly. Bento Workspace can send tasks only to agent chats.');
        if (target.bypass && settings.defaultBypass !== true) throw new Error('This chat uses bypass permissions. Send the task directly, or enable bypass yourself in Settings before using Bento Workspace to control it.');
      }
      if (['send_to_chat', 'attach_files'].includes(name)) {
        const view = await sessions.terminalView(args.id);
        if (notificationCommand(latestRequest) || notifications.selection?.item.chatId === args.id ||
          notifications.items.some(item => item.chatId === args.id && ['manual', 'question'].includes(item.kind)) ||
          blockingScreen(view?.screen)) {
          throw new Error('Review the notification and use the explicit reply command, or handle it directly in its chat.');
        }
      }
      switch (name) {
        case 'list_chats': return sessions.active();
        case 'search_history': return history(args.query || '').slice(0, 70);
        case 'list_projects': { const query = String(args.query || '').toLowerCase(); return (await projectList()).filter(item => `${item.name} ${item.path}`.toLowerCase().includes(query)).slice(0, 40); }
        case 'reopen_chat': { const session = await sessions.resume(args.id); focus(session.id); return session; }
        case 'close_chat': return closeChat(args.id);
        case 'pin_chat': return sessions.pin(args.id, args.pinned);
        case 'open_chat': {
          args = openChatArguments(args);
          if (args.bypass === true && settings.defaultBypass !== true) throw new Error('To enable bypass, choose it yourself in New chat or Settings. Bento Workspace cannot raise the selected permission level.');
          const session = await sessions.create({ agent: args.agent, cwd: args.cwd, name: taskTitle(args.name), effort: taskEffort(latestRequest, args.effort), bypass: args.bypass === false ? false : settings.defaultBypass === true });
          focus(session.id); return session;
        }
        case 'read_chat': return sessions.read(args.id);
        case 'send_to_chat': return sessions.input(args.id, args.text, { coordinator: true, submit: true });
        case 'attach_files': return attach(args.id, args.paths, true);
        case 'focus_chat': return focus(args.id);
        case 'rename_chat': return sessions.rename(args.id, args.name);
        case 'interrupt_chat': sessions.input(args.id, '\x03'); return { delivered: 'Ctrl+C', sessionId: args.id };
        case 'list_workspace': return workspace.list(args);
        case 'read_workspace': return workspace.read(args.entityId, args.step);
        case 'workspace_activity': return workspace.activity(args.date);
        case 'update_workspace': return workspace.update(args.entityId, args);
        case 'show_workspace': {
          if (args.entityId && !(await registry()).entities.some(item => item.id === args.entityId)) throw new Error('Workspace report does not exist');
          workspaceRoute = args.entityId ? `#/${encodeURIComponent(args.entityId)}${Number.isInteger(args.step) ? '/' + args.step : ''}` : null;
          show('workspace', { route: workspaceRoute }); return { shown: true, route: workspaceRoute };
        }
        case 'preview_file': { const preview = await files.preview(args.path); show('workspace', { preview }); return { shown: preview.path }; }
        case 'list_files': return files.list(args.path || repo, 'all', args.query || '');
        case 'get_local_context': return library.overview();
        case 'search_context': return knowledge.searchText(args.query);
        case 'read_context': return knowledge.read(args.path, args.offset);
        case 'list_skills': return knowledge.skills(args.query || '');
        case 'list_mcp': return mcp.list();
        case 'get_app_settings': return { voice: settings.voiceName, style: settings.voiceStyle, model: coordinator.model || 'Codex default', effort: settings.coordinatorEffort, billing: 'Codex subscription for the coordinator; OpenAI API for voice' };
        case 'update_voice': {
          if (typeof args.style === 'string' && args.style.trim()) settings.voiceStyle = args.style.trim().slice(0, 1800);
          if (['cedar', 'marin'].includes(args.voice)) settings.voiceName = args.voice;
          await saveSettings(); broadcast('settings', { settings });
          return { saved: true, voice: settings.voiceName, style: settings.voiceStyle, applies: 'Next voice connection. Reconnect to apply the saved voice and personality.' };
        }
        default: throw new Error('Unknown coordinator tool');
      }
    },
  }).init();
  const quick = await new QuickActions({ stateDir, workspace, context: () => ({ chats: sessions.active(), route: workspaceRoute }), execute: (...args) => coordinator.execute(...args), completed: operation => broadcast('coordinator-result', { operation }) }).init();
  const operations = () => [...coordinator.operations.values(), ...quick.operations.values()].sort((a, b) => (a.at || '').localeCompare(b.at || ''));
  const currentOperations = () => [...operations(), ...notifications.operations.values()]
    .filter(item => conversationOf(item) === coordinatorConversation.conversationId)
    .sort((a, b) => (a.at || '').localeCompare(b.at || '')).slice(-30);
  const currentVoiceHistory = () => voiceHistory.filter(item => conversationOf(item) === coordinatorConversation.conversationId);
  const conversationState = () => ({ coordinatorConversation, operations: currentOperations(), voiceHistory: currentVoiceHistory(), voiceOwner, state: coordinator.state });
  const releaseVoice = () => {
    voiceConnection?.abort(); voiceConnection = null;
    if (voiceOwner) { voiceOwner = null; broadcast('voice-owner', { owner: null }); }
  };
  const checkRevision = data => {
    if (data.contextRevision !== undefined && data.contextRevision !== coordinatorConversation.contextRevision) {
      throw Object.assign(new Error('The coordinator context changed. Send the request again if needed.'), { status: 409 });
    }
  };
  const notifyOperation = operation => {
    const { voiceResult: _voiceResult, ...display } = operation;
    broadcast('coordinator-result', { operation: display });
  };
  const askMak = async (data, reviewId) => {
    checkRevision(data);
    const request = { ...data, ...coordinatorConversation };
    const signal = coordinator.run.signal;
    if (coordinator.operationPromises.has(data.id) || coordinator.operations.has(data.id)) return coordinator.ask(request);
    const notification = notifications.ask(request, signal, reviewId, notifyOperation);
    if (notification) return notification;
    const images = await attachments.coordinatorImages(data.images);
    signal.throwIfAborted();
    if (typeof request.conversation === 'string') {
      request.conversation = request.conversation.split(/(?=\n(?:user|assistant): )/).map(caption =>
        caption.replace(/^(\n?user: )([\s\S]*)$/, (_, prefix, text) => prefix + notificationReplyCaption(text, '[Notification reply]'))).join('');
    }
    if (images.length) return coordinator.ask({ ...request, images });
    const result = await quick.ask(request, signal);
    if (result) return result;
    signal.throwIfAborted();
    return coordinator.ask({ ...request, images });
  };
  coordinator.on('state', state => broadcast('coordinator-state', { state }));
  const telegram = await new TelegramIntegration({
    dir: path.join(networkStateDir || stateDir, 'telegram'),
    reply: workReply(sessions, () => settings.defaultBypass === true),
    converse: telegramConversation({ key: async () => {
      const keys = parseEnv(await readFile(path.join(repo, '.env'), 'utf8').catch(() => ''));
      return keys.OPENAI_API_KEY || keys.OPENAI_KEY || process.env.OPENAI_API_KEY;
    } }),
    ...telegramOptions, changed: () => broadcast('telegram-state', {}),
  }).init();
  const stopTelegramWork = watchTelegramWork(sessions, event => { void telegram.publish(event); });
  coordinator.on('result', operation => broadcast('coordinator-result', { operation }));
  coordinator.on('error-detail', error => broadcast('service-error', { error }));
  sessions.on('session', session => { broadcast('session', { session }); integrations.publish('session', { event: session.status, session }).catch(() => {}); });
  sessions.on('screen-cleared', ({ id }) => broadcast('screen-cleared', { id }));
  mausbot.on('job', job => broadcast('mausbot-job', { job }));
  await mausbot.init();
  sessions.on('terminal-resized', event => {
    for (const ws of clients) if (ws.sessionId === event.id) send(ws, 'terminal-resized', event);
  });
  sessions.on('service-error', error => broadcast('service-error', { error: publicError(error) }));
  sessions.on('output', output => {
    for (const ws of clients) {
      if (ws.sessionId !== output.id) continue;
      if (ws.bufferedAmount > 2 * 1024 * 1024) { ws.close(1013, 'Reconnect to restore the terminal screen'); continue; }
      send(ws, 'output', output);
    }
  });
  sessions.on('notice', notice => { notices.push(notice); if (notices.length > 100) notices.shift(); broadcast('notice', { notice }); if (notice.kind === 'turn-completed' || notice.kind === 'exit') integrations.publish('completion', notice).catch(() => {}); });

  const contentServer = http.createServer(async (request, response) => {
    try {
      if (request.headers.host !== new URL(files.origin).host || !['GET', 'HEAD'].includes(request.method)) throw Object.assign(new Error('Not allowed'), { status: 403 });
      await files.content(request, response, new URL(request.url, files.origin));
    } catch (error) { if (!response.headersSent) json(response, error.status || 404, { error: publicError(error) }); }
  });
  files.origin = await listen(contentServer);

  function authorize(request) {
    if (request.headers.host !== new URL(origin).host) throw Object.assign(new Error('Unexpected host'), { status: 403 });
    if (request.headers.origin && request.headers.origin !== origin) throw Object.assign(new Error('Unexpected origin'), { status: 403 });
    if (!equalSecret(request.headers.authorization, `Bearer ${token}`)) throw Object.assign(new Error('Open Bento Workspace from its desktop launcher'), { status: 401 });
  }
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, origin);
      if (request.headers.host !== new URL(origin).host) throw Object.assign(new Error('Unexpected host'), { status: 403 });
      if (url.pathname === '/health') return json(response, 200, { service: 'mrmak', version: '0.6.0' });
      // An <img> cannot send the bearer token. Its unguessable, short-lived grant
      // is issued only through an authorized messages request for this chat.
      const media = /^\/media\/([a-f0-9-]{36})\/([a-zA-Z0-9_-]{43})$/.exec(url.pathname);
      if (media && ['GET', 'HEAD'].includes(request.method)) return await conversationMedia.serve(request, response, media[1], media[2], 'desktop', url.searchParams.get('download') === '1');
      if (url.pathname.startsWith('/api/')) {
        authorize(request);
        const method = request.method;
        const cardImage = /^\/api\/workspace\/cards\/([^/]+)\/(\d+)\/images$/.exec(url.pathname);
        if (method === 'POST' && cardImage) return json(response, 201, await cards.image(decodeURIComponent(cardImage[1]), Number(cardImage[2]), request, url.searchParams.get('name')));
        if (method === 'POST' && url.pathname === '/api/files/import') {
          if (Number(request.headers['content-length']) > MAX_FILE_BYTES) throw Object.assign(new Error('Choose files of 1 GB or less.'), { status: 413 });
          const result = await importFile(request, url.searchParams.get('folder'), url.searchParams.get('name'));
          await integrations.publish('artifact', { kind: 'imported', ...result });
          broadcast('workspace-changed', {});
          return json(response, 201, result);
        }
        if (method === 'POST' && url.pathname === '/api/attachments') {
          const chunks = []; let length = 0;
          for await (const chunk of request) { length += chunk.length; if (length > MAX_IMAGE_BYTES) throw Object.assign(new Error('Choose an image smaller than 25 MB.'), { status: 413 }); chunks.push(chunk); }
          return json(response, 201, await attachments.save(Buffer.concat(chunks), decodeURIComponent(request.headers['x-file-name'] || 'Screenshot')));
        }
        if (method === 'GET' && url.pathname === '/api/dictation') return json(response, 200, await dictation.status());
        if (method === 'POST' && url.pathname === '/api/transcribe') return json(response, 200, await dictation.transcribe(request, 'desktop', () => !closing));
        const data = ['POST', 'PATCH', 'PUT', 'DELETE'].includes(method) ? await body(request, url.pathname === '/api/files/markdown' ? 12 * 1024 * 1024 : url.pathname.startsWith('/api/workspace/cards') ? 2 * 1024 * 1024 : 256 * 1024) : {};
        if (method === 'POST' && url.pathname === '/api/dictation') return json(response, 200, await chooseDictation(data.provider));
        if (method === 'GET' && url.pathname === '/api/telegram') return json(response, 200, telegram.status());
        if (method === 'POST' && url.pathname === '/api/telegram') return json(response, 200, await telegram.configure(data.action, data.enabled));
        if (method === 'GET' && url.pathname === '/api/mobile') return json(response, 200, mobile.status());
        if (method === 'GET' && url.pathname === '/api/mobile/check') return json(response, 200, await mobile.transport.probe());
        if (method === 'POST' && url.pathname === '/api/mobile/enable') return json(response, 200, await mobile.enable());
        if (method === 'POST' && url.pathname === '/api/mobile/disable') return json(response, 200, await mobile.disable());
        if (method === 'POST' && url.pathname === '/api/mobile/pair') return json(response, 200, await mobile.newPairing());
        if (method === 'POST' && url.pathname === '/api/mobile/approve') return json(response, 200, await mobile.approve(data.id));
        if (method === 'POST' && url.pathname === '/api/mobile/revoke') return json(response, 200, await mobile.revoke(data.id));
        if (method === 'GET' && url.pathname === '/api/network') return json(response, 200, { ...network.dashboard(), mobileEnabled: mobile.active });
        if (method === 'POST' && url.pathname === '/api/network/invite') return json(response, 200, await network.invite());
        if (method === 'POST' && url.pathname === '/api/network/join') return json(response, 200, await network.join(data.invitation));
        if (method === 'POST' && url.pathname === '/api/network/revoke') return json(response, 200, await network.remove(data.id));
        if (method === 'POST' && url.pathname === '/api/network/disconnect') return json(response, 200, await network.disconnect());
        if (method === 'GET' && url.pathname === '/api/bootstrap') {
          const keys = parseEnv(await readFile(path.join(repo, '.env'), 'utf8').catch(() => ''));
          const { operations, voiceHistory } = conversationState();
          return json(response, 200, { repo, contentBase: `${files.origin}/view/${files.repoGrant}`, agents: inventory(), sessions: sessions.list(), settings, sidebar: sidebar.value, selectedId, chatScope: scopeFor(url.searchParams.get('window')), notices, notifications: notifications.publicItems(), coordinator: coordinator.state, coordinatorConversation, voice: { configured: !!(keys.OPENAI_API_KEY || keys.OPENAI_KEY || process.env.OPENAI_API_KEY), owner: voiceOwner }, voiceHistory, operations });
        }
        if (method === 'GET' && url.pathname === '/api/workspace') return json(response, 200, await registry());
        if (method === 'GET' && url.pathname === '/api/workspace/projects') return json(response, 200, await loadGallery());
        if (method === 'GET' && url.pathname === '/api/workspace/agent-usage') return json(response, 200, await readUsage());
        if (method === 'POST' && url.pathname === '/api/workspace/cards') return json(response, 201, await cards.create(data));
        const cardDocument = /^\/api\/workspace\/cards\/([^/]+)\/(\d+)$/.exec(url.pathname);
        if (cardDocument && method === 'GET') return json(response, 200, await cards.read(decodeURIComponent(cardDocument[1]), Number(cardDocument[2])));
        if (cardDocument && method === 'PUT') return json(response, 200, await cards.save(decodeURIComponent(cardDocument[1]), Number(cardDocument[2]), data));
        const cardMetadata = url.pathname.match(/^\/api\/workspace\/entities\/([^/]+)$/);
        if (method === 'PATCH' && cardMetadata) return json(response, 200, await workspace.update(decodeURIComponent(cardMetadata[1]), metadataPatch(data)));
        if (method === 'GET' && url.pathname === '/api/projects') {
          const matches = await projects.detect(url.searchParams.get('path') || repo);
          return json(response, 200, { matches, adapters: projects.adapters.map(item => ({ id: item.id, label: item.label })) });
        }
        if (method === 'GET' && url.pathname === '/api/projects/capabilities') {
          const matches = await projects.detect(url.searchParams.get('path') || repo);
          const selected = matches.find(item => item.adapterId === (url.searchParams.get('adapter') || matches[0]?.adapterId));
          return json(response, 200, selected ? await projects.capabilities(selected) : { matches: [] });
        }
        if (method === 'GET' && url.pathname === '/api/knowledge/providers') return json(response, 200, knowledge.list());
        if (method === 'GET' && url.pathname === '/api/knowledge/search') return json(response, 200, await knowledge.search(url.searchParams.get('q') || '', url.searchParams.get('provider')));
        if (method === 'GET' && url.pathname === '/api/knowledge/document') return json(response, 200, await knowledge.retrieve(url.searchParams.get('provider') || '', url.searchParams.get('ref') || '', url.searchParams.get('offset')));
        if (method === 'GET' && url.pathname === '/api/integrations') return json(response, 200, { providers: integrations.list(), bindings: integrations.bindings.map(({ providerId, externalId, workspaceId, boundAt }) => ({ providerId, externalId, workspaceId, boundAt })) });
        if (method === 'POST' && url.pathname === '/api/integrations/bind') return json(response, 200, await integrations.bind(data));
        if (method === 'GET' && url.pathname === '/api/mausbot/status') return json(response, 200, await mausbot.status());
        if (method === 'POST' && url.pathname === '/api/mausbot/enable') return json(response, 200, await mausbot.setEnabled(data.enabled === true));
        if (method === 'GET' && url.pathname === '/api/mausbot/bots') return json(response, 200, await mausbot.bots());
        if (method === 'GET' && url.pathname === '/api/mausbot/project') return json(response, 200, await mausbot.project(url.searchParams.get('path')));
        if (method === 'POST' && url.pathname === '/api/mausbot/project/bind') return json(response, 200, await mausbot.bind(data));
        if (method === 'POST' && url.pathname === '/api/mausbot/project/unbind') return json(response, 200, await mausbot.unbind(data));
        if (method === 'POST' && url.pathname === '/api/mausbot/jobs') return json(response, 200, await mausbot.createJob(data));
        if (method === 'POST' && url.pathname === '/api/mausbot/jobs/retry') return json(response, 200, await mausbot.retry(data.id));
        if (method === 'POST' && url.pathname === '/api/mausbot/jobs/cancel') return json(response, 200, await mausbot.cancel(data.id));
        if (method === 'POST' && url.pathname === '/api/mausbot/jobs/save') { const saved = await mausbot.saveResult(data); broadcast('workspace-changed', {}); return json(response, 200, saved); }
        if (method === 'GET' && url.pathname === '/api/native/settings') return json(response, 200, nativeSettings.value);
        if (method === 'GET' && url.pathname === '/api/mcp') return json(response, 200, await mcp.list());
        if (method === 'POST' && url.pathname === '/api/mcp/check') return json(response, 200, await mcp.check(data.id));
        if (method === 'POST' && url.pathname === '/api/native/settings') return json(response, 200, await nativeSettings.set(data.winKey));
        if (method === 'POST' && url.pathname === '/api/native/sidebar') return json(response, 200, await sidebar.set(data));
        if (method === 'GET' && url.pathname === '/api/recent-projects') return json(response, 200, await projectList());
        if (method === 'POST' && url.pathname === '/api/recent-projects/pin') {
          const project = (await projectList()).find(item => typeof data.path === 'string' && projectKey(item.path) === projectKey(data.path));
          if (!project || typeof data.pinned !== 'boolean') throw new Error('Choose a project from the list.');
          const others = (settings.pinnedProjects || []).filter(item => projectKey(item) !== projectKey(project.path));
          settings.pinnedProjects = data.pinned ? [...others, project.path].slice(-30) : others;
          await saveSettings(); broadcast('settings', { settings });
          return json(response, 200, await projectList());
        }
        if (method === 'GET' && url.pathname === '/api/read-aloud') return json(response, 200, await readAloud.status());
        if (method === 'POST' && url.pathname === '/api/preview/show') {
          // A link in a chat may be relative to that chat's working folder.
          const base = typeof data.sessionId === 'string' ? sessions.get(data.sessionId).cwd : repo;
          const target = await localPath(base, data.path);
          if ((await stat(target)).isDirectory()) { native({ type: 'reveal', path: target }); return json(response, 200, { shown: 'folder', path: target }); }
          const preview = await files.preview(target); show('workspace', { preview });
          return json(response, 200, { shown: 'preview', path: preview.path });
        }
        if (method === 'GET' && url.pathname === '/api/history') return json(response, 200, history(url.searchParams.get('q') || ''));
        if (method === 'POST' && url.pathname === '/api/history/import') return json(response, 201, await sessions.importConversation(data));
        if (method === 'GET' && url.pathname === '/api/files') return json(response, 200, await files.list(url.searchParams.get('path') || repo, url.searchParams.get('mode') || 'main', url.searchParams.get('q') || ''));
        if (method === 'POST' && url.pathname === '/api/files/pick') {
          if (typeof data.requestId !== 'string' || !/^[a-f\d-]{36}$/i.test(data.requestId)) throw new Error('Invalid file picker request.');
          const label = data.window ?? 'chats';
          if (!chatWindow(label)) throw new Error('Unknown Chats window');
          native({ type: 'pick-files', window: label, requestId: data.requestId });
          return json(response, 200, { requested: true });
        }
        if (method === 'POST' && url.pathname === '/api/files/drag') {
          const paths = await dragFiles(data.paths);
          native({ type: 'drag-files', window: 'workspace', paths });
          return json(response, 200, { requested: true });
        }
        if (method === 'POST' && url.pathname === '/api/files/move') {
          const result = await moveFile(data.path, data.folder);
          broadcast('workspace-changed', {});
          return json(response, 200, result);
        }
        if (method === 'POST' && url.pathname === '/api/files/recycle') {
          const file = await recyclePath(data.path, repo);
          native({ type: 'recycle-file', path: file });
          return json(response, 200, { requested: true, path: file });
        }
        // Read-only views for the Files tab: Git state, one file's diff, a folder's size map
        // and what the chosen chat's agent read and wrote.
        if (method === 'GET' && url.pathname === '/api/files/git') return json(response, 200, await fileInsights.status(url.searchParams.get('path') || repo));
        if (method === 'GET' && url.pathname === '/api/files/diff') return json(response, 200, await fileInsights.diff(url.searchParams.get('path') || ''));
        if (method === 'GET' && url.pathname === '/api/files/map') return json(response, 200, await folderMap(url.searchParams.get('path') || repo));
        if (method === 'GET' && url.pathname === '/api/files/activity') { const id = url.searchParams.get('id'); const session = id && sessions.items.get(id); return json(response, 200, { id: session?.id || null, cwd: session?.cwd || null, files: session ? (await transcripts.read(session)).files || [] : [] }); }
        if (method === 'GET' && url.pathname === '/api/preview') return json(response, 200, await files.preview(url.searchParams.get('path') || ''));
        if (method === 'POST' && url.pathname === '/api/files/markdown') {
          const preview = await files.saveMarkdown(data); await integrations.publish('artifact', { kind: 'updated', path: preview.path, name: preview.name }); broadcast('workspace-changed', {});
          return json(response, 200, preview);
        }
        if (method === 'POST' && url.pathname === '/api/settings') {
          if (inventory().some(item => item.id === data.defaultAgent)) settings.defaultAgent = data.defaultAgent;
          if (typeof data.defaultBypass === 'boolean') settings.defaultBypass = data.defaultBypass;
          if (workerEfforts.includes(data.defaultEffort)) settings.defaultEffort = data.defaultEffort;
          if (Number.isInteger(data.terminalFontSize) && data.terminalFontSize >= 10 && data.terminalFontSize <= 24) settings.terminalFontSize = data.terminalFontSize;
          if (['focus', 'original'].includes(data.terminalAppearance)) settings.terminalAppearance = data.terminalAppearance;
          if (typeof data.terminalOptionMeta === 'boolean') settings.terminalOptionMeta = data.terminalOptionMeta;
          if (Number.isInteger(data.handoffAfter) && (data.handoffAfter === 0 || (data.handoffAfter >= 10 && data.handoffAfter <= 500))) settings.handoffAfter = data.handoffAfter;
          if (Number.isInteger(data.handoffAt) && (data.handoffAt === 0 || (data.handoffAt >= 30 && data.handoffAt <= 95))) settings.handoffAt = data.handoffAt;
          if (['full', 'compact', 'hidden'].includes(data.systemEvents)) settings.systemEvents = data.systemEvents;
          if (isThemePreference(data.workspaceTheme)) settings.workspaceTheme = data.workspaceTheme;
          if (isThemePreference(data.chatTheme)) settings.chatTheme = data.chatTheme;
          let languageChanged = false;
          if (isUiLanguage(data.uiLanguage) && data.uiLanguage !== settings.uiLanguage) { settings.uiLanguage = data.uiLanguage; languageChanged = true; }
          if (['medium', 'high'].includes(data.coordinatorEffort)) settings.coordinatorEffort = data.coordinatorEffort;
          if (['cedar', 'marin'].includes(data.voiceName)) settings.voiceName = data.voiceName;
          if (typeof data.showTalkMascot === 'boolean') settings.showTalkMascot = data.showTalkMascot;
          if (data.groupColors && typeof data.groupColors === 'object' && !Array.isArray(data.groupColors)) settings.groupColors = Object.fromEntries(Object.entries(data.groupColors).filter(([name, value]) => name.length <= 60 && typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)).slice(0, 200).map(([name, value]) => [name, value.toLowerCase()]));
          if (Array.isArray(data.collapsedGroups)) settings.collapsedGroups = [...new Set(data.collapsedGroups.filter(item => typeof item === 'string' && item.length <= 60))].slice(0, 200);
          await saveSettings(); broadcast('settings', { settings });
          if (languageChanged) mobile?.broadcast({ type: 'language', uiLanguage: settings.uiLanguage });
          return json(response, 200, settings);
        }
        if (method === 'POST' && url.pathname === '/api/sessions') { const session = await sessions.create({ ...data, bypass: data.bypass ?? settings.defaultBypass, effort: data.effort ?? settings.defaultEffort }); await integrations.publish('session', { event: 'started', session }); if (data.focus !== false) focus(session.id); return json(response, 201, session); }
        if (method === 'POST' && url.pathname === '/api/groups/by-project') return json(response, 200, await sessions.toggleProjectGroups());
        if (method === 'POST' && url.pathname === '/api/groups/move') return json(response, 200, await sessions.moveGroup(data.group, data.pinned, data.targetId, data.position));
        if (method === 'POST' && url.pathname === '/api/groups/rename') {
          // A renamed group keeps its color and collapsed state; merging into an
          // existing group keeps that group's.
          const from = groupLabel(data.from), to = groupLabel(data.to);
          const merging = sessions.list().some(item => item.group === to);
          const result = await sessions.renameGroup(from, to);
          if (from !== to) {
            const { [from]: color, ...colors } = settings.groupColors || {};
            settings.groupColors = color && !merging ? { ...colors, [to]: color } : colors;
            const collapsed = settings.collapsedGroups || [];
            settings.collapsedGroups = [...new Set(collapsed.filter(item => item !== from).concat(collapsed.includes(from) && !merging ? [to] : []))];
            for (const [label, scope] of chatWindows) {
              if (scope?.kind !== 'group' || scope.value !== from) continue;
              const chatScope = { kind: 'group', value: to, label: to };
              chatWindows.set(label, chatScope);
              native({ type: 'window', action: 'title', window: label, caption: to });
              for (const ws of clients) if (ws.window === label) send(ws, 'chat-scope', { chatScope });
            }
            await saveSettings(); broadcast('settings', { settings });
          }
          return json(response, 200, result);
        }
        if (method === 'POST' && url.pathname === '/api/groups/delete') {
          // The group's color and collapsed state go with it; the chats stay.
          const name = groupLabel(data.name);
          const result = await sessions.deleteGroup(name);
          const colors = { ...(settings.groupColors || {}) }; delete colors[name];
          settings.groupColors = colors;
          settings.collapsedGroups = (settings.collapsedGroups || []).filter(item => item !== name);
          await saveSettings(); broadcast('settings', { settings });
          return json(response, 200, result);
        }
        const sessionRoute = /^\/api\/sessions\/([\w-]+)(?:\/(\w+))?$/.exec(url.pathname);
        if (sessionRoute) {
          const [, id, action] = sessionRoute;
          if (method === 'GET' && action === 'screen') return json(response, 200, await sessions.read(id));
          if (method === 'GET' && action === 'messages') {
            const session = sessions.get(id);
            const value = await conversationMedia.present(await transcripts.read(session), session, 'desktop', grant => `/media/${session.id}/${grant}`);
            // Bento Workspace answers Claude Code's cache warning itself while it applies a footer model change.
            return json(response, 200, { ...value, prompt: session.process && !switchingModel(id) ? await readPrompt(sessions, id) : null });
          }
          if (method === 'GET' && action === 'earlier') {
            const session = sessions.get(id), before = url.searchParams.get('before');
            if (before && before.length > 256) throw Object.assign(new Error('Choose a message to read earlier history.'), { status: 400 });
            const value = await transcripts.older(session, before);
            return json(response, 200, await conversationMedia.present(value, session, 'desktop', grant => `/media/${session.id}/${grant}`));
          }
          if (method === 'GET' && action === 'export') {
            const history = await transcripts.fullHistory(sessions.get(id));
            if (!history) throw Object.assign(new Error('This conversation has no readable local history.'), { status: 404 });
            return json(response, 200, { messages: history.messages.filter(message => message.role !== 'system' && message.text.trim()).map(({ role, text }) => ({ role, text })) });
          }
          if (method === 'GET' && action === 'commands') { const session = sessions.get(id); return json(response, 200, await chatCommands(session.agent, session.cwd, mcpOptions)); }
          if (action === 'skills') {
            const session = sessions.get(id);
            if (method === 'GET') {
              const skill = url.searchParams.get('skill');
              return json(response, 200, skill ? await chatSkills.detail(session, skill) : await chatSkills.list(session));
            }
            if (method === 'POST' && data.action === 'save') {
              return json(response, 200, await chatSkills.save(session, data.skill, data.revision, data.instructions));
            }
            if (method === 'POST' && data.action === 'setEnabled') {
              await chatSkills.setEnabled(session, data.skill, data.enabled);
              await sessions.persist();
              return json(response, 200, await chatSkills.list(session));
            }
          }
          if (method === 'GET' && action === 'stats') {
            const session = sessions.get(id);
            const { supported, userMessages = 0, truncated = false, model = null, effort = null, modelName = null } = await liveStats(session, await transcripts.read(session), stateDir);
            return json(response, 200, { supported, userMessages, truncated, model, ...(modelName && { modelName }), effort, handoff: handoffs.state(id) });
          }
          if (method === 'GET' && action === 'models') return json(response, 200, await modelOptions(sessions.get(id)));
          if (method === 'POST' && action === 'model') return json(response, 200, await applyChoice(sessions, stateDir, id, { model: data.model ?? undefined, effort: data.effort ?? undefined }));
          if (method === 'POST' && action === 'handoff') return json(response, 200, handoffs.start(id));
          if (method === 'POST' && action === 'prompt') return json(response, 200, await answerPrompt(sessions, id, data.id, data.choice));
          if (method === 'POST' && action === 'rewind') return json(response, 200, await rewindToMessage(sessions, transcripts, id, String(data.messageId || '')));
          if (method === 'POST' && action === 'speak') {
            const controller = new AbortController(), abort = () => controller.abort();
            sessions.get(id); response.once('close', abort);
            try {
              const audio = await readAloud.synthesize('desktop', data, controller.signal);
              response.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': audio.length, 'Cache-Control': 'no-store' }); response.end(audio); return;
            } finally { response.off('close', abort); }
          }
          if (method === 'POST' && action === 'send') {
            // One prompt: the text and any attached paths are pasted together, then submitted.
            const session = sessions.get(id), text = typeof data.text === 'string' ? data.text : '';
            const paths = Array.isArray(data.paths) && data.paths.length ? await attachments.paths(data.paths) : [];
            if (!text.trim() && !paths.length) throw new Error('Write a message or attach a file.');
            return json(response, 200, sessions.input(id, `${text}${paths.length ? `${text ? '\n' : ''}${attachmentText(paths, session.agent)}` : ''}`, { coordinator: true, submit: true }));
          }
          if (method === 'POST' && action === 'focus') return json(response, 200, focus(id));
          if (method === 'POST' && action === 'transfer') {
            const session = sessions.get(id);
            return json(response, 200, await releaseConversation(session, () => closeChat(id)));
          }
          if (method === 'POST' && action === 'stop') return json(response, 200, sessions.stop(id));
          if (method === 'POST' && action === 'resume') { const session = await sessions.resume(id, data.nativeId); if (data.focus !== false) focus(id); return json(response, 200, session); }
          if (method === 'POST' && action === 'attach') return json(response, 200, await attach(id, data.paths));
          if (method === 'POST' && action === 'clear') return json(response, 200, await sessions.clearScreen(id));
          if (method === 'POST' && action === 'reorder') return json(response, 200, await sessions.reorder(id, data.targetId, data.position));
          if (method === 'POST' && action === 'input') return json(response, 200, sessions.input(id, data.text, { coordinator: data.paste !== false, submit: data.submit !== false }));
          if (method === 'PATCH' && !action) return json(response, 200, typeof data.pinned === 'boolean' ? sessions.pin(id, data.pinned) : typeof data.unread === 'boolean' ? sessions.mark(id, data.unread) : 'handoffSnooze' in data ? sessions.snoozeHandoff(id, data.handoffSnooze) : 'tabColor' in data ? sessions.color(id, data.tabColor) : 'group' in data ? await sessions.assign(id, data.group) : sessions.rename(id, data.name));
          if (method === 'DELETE' && !action) return json(response, 200, await closeChat(id));
        }
        if (method === 'POST' && url.pathname === '/api/browseros/split') {
          if (process.platform !== 'win32') throw Object.assign(new Error('Side-by-side BrowserOS neo is available on Windows.'), { status: 501 });
          if (typeof data.requestId !== 'string' || !/^[a-f0-9-]{36}$/i.test(data.requestId)) throw new Error('Invalid BrowserOS window request.');
          const window = data.window || 'chats';
          if (!chatWindow(window)) throw new Error('Unknown Chats window');
          native({ type: 'browseros-split', requestId: data.requestId, window });
          return json(response, 200, { requested: true });
        }
        if (method === 'POST' && url.pathname === '/api/window') {
          if (data.window === 'chats' && data.action === 'new') {
            let scope = null;
            if (data.scope != null) {
              const { kind, value } = data.scope;
              const chats = sessions.list();
              if (kind === 'session' && typeof value === 'string') {
                const chat = chats.find(item => item.id === value && item.open);
                if (!chat) throw new Error('Unknown open chat');
                scope = { kind, value, label: chat.name };
              } else if (kind === 'group' && typeof value === 'string' && chats.some(item => item.group === value)) {
                scope = { kind, value, label: value };
              } else if (kind === 'project' && typeof value === 'string') {
                const folder = chats.find(item => projectKey(item.cwd) === projectKey(value))?.cwd;
                if (!folder) throw new Error('Unknown chat project');
                scope = { kind, value: folder, label: path.basename(folder) || folder };
              } else throw new Error('Unknown chat group');
            }
            const label = 'chats-' + randomUUID();
            chatWindows.set(label, scope);
            const opener = chatWindow(data.opener) ? data.opener : 'chats';
            native({ type: 'window', action: 'new', window: label, caption: scope?.label || '', opener });
            return json(response, 201, { window: label, chatScope: scope });
          }
          if ((!chatWindow(data.window) && !['workspace', 'talk'].includes(data.window)) || !['show', 'hide', 'minimize', 'pin'].includes(data.action)) throw new Error('Unknown window action');
          native({ type: 'window', action: data.action, window: data.window, value: !!data.value }); return json(response, 200, { requested: true });
        }
        if (method === 'POST' && url.pathname === '/api/reveal') {
          const base = typeof data.sessionId === 'string' ? sessions.get(data.sessionId).cwd : repo;
          const file = await localPath(base, data.path);
          native({ type: 'reveal', path: file }); return json(response, 200, { requested: true });
        }
        if (method === 'POST' && url.pathname === '/api/coordinator') return json(response, 200, await askMak(data));
        if (method === 'POST' && url.pathname === '/api/notifications/review') {
          if (typeof data.itemId !== 'string' || !/^[a-f0-9]{64}$/.test(data.itemId)) throw new Error('Choose a notification.');
          return json(response, 200, await askMak(data, data.itemId));
        }
        if (method === 'POST' && url.pathname === '/api/coordinator/prepare') { await coordinator.start(); return json(response, 200, { ready: true, model: coordinator.model }); }
        if (method === 'GET' && url.pathname === '/api/coordinator/context') return json(response, 200, await library.overview({ excerpts: true }));
        if (method === 'POST' && url.pathname === '/api/coordinator/conversation') {
          checkRevision(data);
          if (!['stop', 'reset', 'new'].includes(data.action)) throw new Error('Choose a coordinator conversation action.');
          coordinator.cancel();
          notifications.reset();
          if (data.action !== 'stop') {
            const contextRevision = coordinatorConversation.contextRevision + 1;
            coordinatorConversation = { contextRevision, conversationId: data.action === 'new' ? contextRevision : coordinatorConversation.conversationId };
            releaseVoice();
            broadcast('coordinator-conversation', conversationState());
            await saveJson(conversationPath, coordinatorConversation);
          } else broadcast('coordinator-stopped', {});
          return json(response, 200, conversationState());
        }
        if (method === 'POST' && url.pathname === '/api/live/transcript') {
          if (typeof data.id !== 'string' || data.id.length > 200 || !Array.isArray(data.captions)) throw new Error('A voice session and captions are required.');
          const privateReply = settings.uiLanguage === 'pt-BR' ? '[Resposta a uma notificação]' : '[Notification reply]';
          const captions = data.captions.slice(-50).filter(item => ['user', 'assistant'].includes(item.role) && typeof item.text === 'string')
            .map(item => ({ role: item.role, text: (item.role === 'user' ? notificationReplyCaption(item.text, privateReply) : item.text).slice(0, 1000), start: Number(item.start) || 0, end: Number(item.end) || 0 }));
          const conversationId = Number.isSafeInteger(data.conversationId) ? data.conversationId : coordinatorConversation.conversationId;
          const transcript = { id: data.id, conversationId, at: new Date().toISOString(), captions };
          voiceHistory = [...voiceHistory.filter(item => item.id !== data.id || conversationOf(item) !== conversationId), transcript].slice(-12);
          if (conversationId === coordinatorConversation.conversationId) broadcast('voice-history', { voiceHistory: currentVoiceHistory() });
          const snapshot = voiceHistory;
          transcriptSave = transcriptSave.catch(() => {}).then(() => saveJson(transcriptPath, snapshot)); await transcriptSave;
          return json(response, 200, { saved: true });
        }
        if (method === 'POST' && url.pathname === '/api/live/release') {
          if (voiceOwner?.clientId === data.clientId && voiceConnection?.id === data.connectionId) releaseVoice();
          return json(response, 200, { released: true });
        }
        if (method === 'POST' && url.pathname === '/api/live/claim') {
          checkRevision(data);
          if (!voiceClient(data.clientId) || typeof data.connectionId !== 'string' || !data.connectionId || data.connectionId.length > 100) throw new Error('Open Talk to Bento to start voice.');
          if (voiceOwner) throw Object.assign(new Error('Voice is already active in Talk to Bento.'), { status: 409 });
          voiceConnection = new AbortController();
          voiceConnection.id = data.connectionId;
          voiceOwner = { clientId: data.clientId, surface: 'talk' };
          broadcast('voice-owner', { owner: voiceOwner });
          return json(response, 200, { claimed: true });
        }
        if (method === 'POST' && url.pathname === '/api/live/session') {
          checkRevision(data);
          const connection = voiceConnection;
          if (!connection || connection.id !== data.connectionId || voiceOwner?.clientId !== data.clientId || connection.started) throw new Error('A microphone connection is required');
          if (typeof data.sdp !== 'string' || !data.sdp.trim()) throw new Error('A microphone connection is required');
          connection.started = true;
          try {
            const keys = parseEnv(await readFile(path.join(repo, '.env'), 'utf8').catch(() => ''));
            connection.signal.throwIfAborted();
            const key = keys.OPENAI_API_KEY || keys.OPENAI_KEY || process.env.OPENAI_API_KEY;
            if (!key) throw new Error('Add OPENAI_API_KEY to the repository .env, then press the nose again.');
            const result = await fetch('https://api.openai.com/v1/live/sessions', {
              method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }, signal: AbortSignal.any([connection.signal, AbortSignal.timeout(30000)]),
                body: JSON.stringify({ session: voiceSession(settings), transport: { type: 'webrtc', sdp: data.sdp } }),
            });
            const value = await result.json().catch(() => ({}));
            connection.signal.throwIfAborted();
            if (!result.ok) throw new Error(`OpenAI Live (${result.status}): ${value.error?.message || 'Session could not be started'}`);
            return json(response, 201, value);
          } catch (error) { if (voiceConnection === connection) releaseVoice(); throw error; }
        }
        throw Object.assign(new Error('Endpoint not found'), { status: 404 });
      }
      if (!['GET', 'HEAD'].includes(request.method)) throw Object.assign(new Error('Not allowed'), { status: 405 });
      const relative = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
      const { file, info } = await realFile(uiDir, relative);
      if (!info.isFile()) throw new Error('File not found');
      await serveFile(request, response, file, info, {
        'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY',
        'Content-Security-Policy': `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob: ${files.origin}; media-src 'self' blob: ${files.origin}; connect-src 'self' ws://127.0.0.1:* ${files.origin}; frame-src http://127.0.0.1:*; object-src 'none'; base-uri 'self'; frame-ancestors 'none'`,
      });
    } catch (error) { if (!response.headersSent) json(response, error.status || 400, { error: publicError(error), ...(error.code === tailscaleHttpsRequired ? { code: error.code } : {}) }); }
  });
  const origin = await listen(server);
  files.uiOrigin = origin;
  const network = await new DeviceNetwork({ stateDir: networkStateDir || stateDir, sessions, relay: mobileOptions?.networkRelay, getOrigin: () => mobile?.active ? mobile.origin : '' }).init();
  mobile = await new MobileGateway({ ...mobileOptions, network, transcripts, readAloud, dictation, chooseDictation, chooseLanguage, repo, uiDir, stateDir, sessions, attachments, closeChat, settings: () => settings, changed: state => broadcast('mobile-state', { mobile: state }) }).init();
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, origin);
    if (request.headers.host !== new URL(origin).host || request.headers.origin !== origin || url.pathname !== '/events') { socket.destroy(); return; }
    wss.handleUpgrade(request, socket, head, ws => wss.emit('connection', ws));
  });
  wss.on('connection', ws => {
    ws.authenticated = false; ws.sessionId = null;
    const authTimer = setTimeout(() => ws.close(1008, 'Authentication required'), 5000);
    ws.on('message', async raw => {
      try {
        const message = JSON.parse(raw.toString());
        if (!ws.authenticated) {
          if (message.type !== 'auth' || !equalSecret(message.token, token)) return ws.close(1008, 'Authentication failed');
          ws.authenticated = true; ws.clientId = message.clientId; ws.surface = message.surface;
          ws.window = ws.surface === 'chats' && chatWindow(message.window) ? message.window : ws.surface;
          clients.add(ws); clearTimeout(authTimer);
          send(ws, 'connected', { sessions: sessions.list(), selectedId, chatScope: scopeFor(ws.window), notifications: notifications.publicItems(), sidebar: sidebar.value, ...conversationState() }); return;
        }
        if (message.type === 'subscribe') {
          ws.sessionId = message.id;
          const snapshot = await sessions.snapshot(message.id);
          if (ws.sessionId === message.id) send(ws, 'snapshot', snapshot);
        } else if (message.type === 'unsubscribe' && ws.sessionId === message.id) ws.sessionId = null;
        else if (message.type === 'input') sessions.input(message.id, message.data);
        else if (message.type === 'resize' && ws.sessionId === message.id) sessions.resize(message.id, message.cols, message.rows);
        else if (message.type === 'selected') { sessions.get(message.id); select(message.id); }
        else if (message.type === 'seen' && ws.surface === 'chats' && ws.sessionId === message.id) sessions.seen(message.id, message.completionVersion);
        else if (message.type === 'workspace-route') workspaceRoute = String(message.route || '').slice(0, 500) || null;
        else if (message.type === 'ping') send(ws, 'pong', {});
      } catch (error) { send(ws, 'service-error', { error: publicError(error) }); }
    });
    ws.on('close', () => { clearTimeout(authTimer); clients.delete(ws); if (voiceOwner?.clientId === ws.clientId && ![...clients].some(client => client.clientId === ws.clientId)) releaseVoice(); });
    ws.on('error', () => {});
  });
  let watcher;
  try { watcher = watch(path.join(repo, 'workspace', 'workspace.json'), () => broadcast('workspace-changed', {})); watcher.on('error', () => {}); } catch { /* Registry may be created after first setup. */ }
  const restoreTimer = restoreSessions ? setTimeout(() => sessions.restore().catch(error => sessions.emit('service-error', error)), 100) : null;
  return {
    origin, contentOrigin: files.origin, token, sessions, coordinator, quick, notifications, workspace, cards, files, projects, knowledge, integrations, mausbot, mobile,
    urls: { workspace: `${origin}/?desktop=1&surface=workspace&token=${token}`, chats: `${origin}/?desktop=1&surface=chats&token=${token}`, talk: `${origin}/?desktop=1&surface=talk&token=${token}` },
      nativeMessage: event => {
        if (event.type === 'window-closed') chatWindows.delete(event.window);
        else if (event.type === 'desktop-sidebar') sidebar.receive(event);
        else nativeSettings.receive(event);
      },
      async close() {
        if (closing) return; closing = true; mcp.close(); nativeSettings.close(); sidebar.close(); await files.writes.catch(() => {});
      stopTelegramWork(); await telegram.close();
      watcher?.close(); clearTimeout(restoreTimer); releaseVoice(); await coordinator.close(); await notifications.close(); clearTimeout(settingsTimer); await saveSettings(); await transcriptSave; await quick.saves; await workspace.writes;
      dictation.close(); await mausbot.close(); await network.close(); await mobile.close();
      for (const ws of wss.clients) ws.terminate();
      wss.close(); await sessions.close();
      server.closeAllConnections(); contentServer.closeAllConnections();
      await Promise.all([new Promise(resolve => server.close(resolve)), new Promise(resolve => contentServer.close(resolve)), files.close()]);
    },
  };
}
