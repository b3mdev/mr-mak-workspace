import { useSyncExternalStore } from 'react'
import type { ChatScope, DesktopState, Preview, ServiceEvent } from './types'
import { anySignal } from '../lib/abort'
import { tNow } from '../lib/i18n/translate'

const params = new URLSearchParams(window.location.search)
export const isDesktop = params.get('desktop') === '1'
const requestedSurface = params.get('surface')
export const surface = requestedSurface === 'chats' || requestedSurface === 'talk' ? requestedSurface : 'workspace'
export const windowLabel = surface === 'chats' ? params.get('window') || 'chats' : surface
export const clientId = crypto.randomUUID()
const native = window as Window & { __MRMAK_BOOTSTRAP_TOKEN__?: string }
const token = native.__MRMAK_BOOTSTRAP_TOKEN__ || params.get('token') || ''
delete native.__MRMAK_BOOTSTRAP_TOKEN__
// Remove credentials left by older versions. Authentication now stays in memory.
sessionStorage.removeItem('mrmak.token')
if (isDesktop && token) {
  params.delete('token')
  history.replaceState(null, '', `${location.pathname}?${params}${location.hash}`)
}
const listeners = new Set<() => void>()
const events = new Set<(event: ServiceEvent) => void>()
let state: DesktopState = {
  sidebar: { available: false, enabled: false, side: 'left', docked: false },
  ready: false, connected: false, error: null, repo: '', contentBase: '', agents: [], sessions: [], selectedId: null, notices: [], notifications: [],
  chatScope: null, settings: { defaultAgent: 'codex', defaultBypass: false }, coordinator: 'idle', coordinatorConversation: { conversationId: 0, contextRevision: 0 }, voice: { configured: false, owner: null }, operations: [], preview: null, voiceHistory: [],
}
let socket: WebSocket | null = null
let started = false
let reconnectTimer = 0
let leaving = false
const update = (values: Partial<DesktopState>) => { state = { ...state, ...values }; listeners.forEach(listener => listener()) }
export const desktopState = () => state
export const useDesktop = () => useSyncExternalStore(listener => { listeners.add(listener); return () => listeners.delete(listener) }, desktopState)
export const onServiceEvent = (listener: (event: ServiceEvent) => void) => { events.add(listener); return () => { events.delete(listener) } }
export const setPreview = (preview: Preview | null) => update({ preview })
export const dismissError = () => update({ error: null })
export const reportError = (error: unknown) => update({ error: error instanceof Error ? error.message : String(error) })
export const contentUrl = (relative: string) => isDesktop ? `${state.contentBase}${relative}` : relative
export function applyCoordinatorConversation(snapshot: ServiceEvent, reconnect = false) {
  const conversation = snapshot.coordinatorConversation
  if (!conversation || (!reconnect && conversation.contextRevision <= state.coordinatorConversation.contextRevision)) return
  update({
    coordinatorConversation: conversation, coordinator: snapshot.state || 'idle',
    operations: snapshot.operations || [], voiceHistory: snapshot.voiceHistory || [],
    voice: { ...state.voice, owner: snapshot.voiceOwner || null },
  })
}

export async function api<T>(path: string, data?: unknown, method?: string, options: { keepalive?: boolean; signal?: AbortSignal } = {}): Promise<T> {
  const response = await fetch(`/api${path}`, {
    ...options,
    method: method || (data === undefined ? 'GET' : 'POST'),
    headers: { Authorization: `Bearer ${token}`, ...(data === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: data === undefined ? undefined : JSON.stringify(data),
  })
  const value = await response.json()
  if (!response.ok) throw Object.assign(new Error(value.error || tNow('client.requestFailed', { status: response.status })), typeof value.code === 'string' ? { code: value.code } : {})
  return value as T
}
export function pickFiles(): Promise<string[]> {
  const requestId = crypto.randomUUID()
  return new Promise((resolve, reject) => {
    const cleanup = () => { window.removeEventListener('mrmak-picked-files', picked); window.removeEventListener('pagehide', closed) }
    const picked = (event: Event) => {
      const detail = (event as CustomEvent<{ requestId: string; paths: string[] }>).detail
      if (detail?.requestId !== requestId) return
      cleanup(); resolve(detail.paths)
    }
    const closed = () => { cleanup(); reject(new Error(tNow('client.pickerClosed'))) }
    window.addEventListener('mrmak-picked-files', picked)
    window.addEventListener('pagehide', closed)
    api('/files/pick', { requestId, window: windowLabel }).catch(error => { cleanup(); reject(error) })
  })
}
export async function uploadImage(file: File): Promise<{ path: string; name: string }> {
  const response = await fetch('/api/attachments', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(file.name || 'Screenshot.png') }, body: file })
  const value = await response.json()
  if (!response.ok) throw new Error(value.error || tNow('client.imageSaveFailed'))
  return value
}
export async function uploadFile(file: File, folder: string): Promise<{ path: string; name: string; renamed: boolean }> {
  const response = await fetch(`/api/files/import?folder=${encodeURIComponent(folder)}&name=${encodeURIComponent(file.name)}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' }, body: file,
  })
  const value = await response.json()
  if (!response.ok) throw new Error(value.error || tNow('client.fileCopyFailed'))
  return value
}
export async function uploadCardImage(entityId: string, step: number, file: File): Promise<{ image: string }> {
  const response = await fetch(`/api/workspace/cards/${encodeURIComponent(entityId)}/${step}/images?name=${encodeURIComponent(file.name)}`, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' }, body: file,
  })
  const value = await response.json()
  if (!response.ok) throw new Error(value.error || tNow('client.cardImageFailed'))
  return value
}
export function sendEvent(value: unknown) {
  if (socket?.readyState !== WebSocket.OPEN) return false
  socket.send(JSON.stringify(value)); return true
}
export function selectChat(id: string) {
  update({ selectedId: id })
  sendEvent({ type: 'selected', id })
  if (windowLabel === 'chats') localStorage.setItem('mrmak.selectedChat', id)
}
export const windowAction = (target: string, action = 'show', value?: boolean) => api('/window', { window: target, action, value }).catch(reportError)
export const openChatWindow = (scope?: Pick<ChatScope, 'kind' | 'value'>) =>
  api('/window', { window: 'chats', action: 'new', scope, opener: windowLabel }).catch(reportError)

export async function startDesktop() {
  if (started) return
  started = true
  try {
    const initial = await api<DesktopState>('/bootstrap?window=' + encodeURIComponent(windowLabel))
    const selected = windowLabel === 'chats' ? localStorage.getItem('mrmak.selectedChat') : null
    update({ ...initial, ready: true, error: null, selectedId: initial.sessions.some(item => item.open && item.id === selected) ? selected : initial.selectedId })
    connect()
  } catch (error) { started = false; reportError(error) }
}
function connect() {
  socket = new WebSocket(`${location.origin.replace('http:', 'ws:')}/events`)
  socket.onopen = () => socket?.send(JSON.stringify({ type: 'auth', token, clientId, surface, window: windowLabel }))
  socket.onmessage = ({ data }) => {
    const event = JSON.parse(data) as ServiceEvent
    if (event.type === 'connected' || event.type === 'coordinator-conversation') applyCoordinatorConversation(event, event.type === 'connected')
    if (event.type === 'connected') update({ connected: true, sessions: event.sessions || state.sessions, selectedId: surface === 'chats' ? state.selectedId : event.selectedId ?? null, chatScope: event.chatScope || null, coordinator: event.state || state.coordinator, error: null })
    if (event.type === 'selection' && surface !== 'chats') update({ selectedId: event.selectedId || null })
    if (event.type === 'chat-scope') update({ chatScope: event.chatScope || null })
    if (event.notifications) update({ notifications: event.notifications })
    if (event.sidebar) update({ sidebar: event.sidebar })
    if (event.type === 'session' && event.session) {
      const next = event.session
      update({
        sessions: state.sessions.some(item => item.id === next.id) ? state.sessions.map(item => item.id === next.id ? next : item) : [...state.sessions, next],
        selectedId: !next.open && next.id === state.selectedId ? null : state.selectedId,
      })
    }
    if (event.type === 'removed') {
      const sessions = state.sessions.filter(item => item.id !== event.id)
      update({ sessions, selectedId: state.selectedId === event.id ? null : state.selectedId })
    }
    if (event.type === 'service-error') reportError(event.error || tNow('client.connectionError'))
    if (event.type === 'coordinator-state') update({ coordinator: event.state || 'idle' })
    if (event.type === 'coordinator-result' && event.operation && (event.operation.conversationId ?? 0) === state.coordinatorConversation.conversationId) {
      const operation = event.operation
      update({ operations: [...state.operations.filter(item => item.id !== operation.id), operation].slice(-50) })
    }
    if (event.type === 'voice-history' && event.voiceHistory) update({ voiceHistory: event.voiceHistory })
    if (event.type === 'settings' && event.settings) update({ settings: event.settings })
    if (event.type === 'notice' && event.notice) update({ notices: [...state.notices, event.notice].slice(-100) })
    if (event.type === 'voice-owner') update({ voice: { ...state.voice, owner: event.owner || null } })
    if (event.type === 'navigate') {
      if (surface === 'chats' && event.window === windowLabel && event.sessionId) selectChat(event.sessionId)
      if (surface === 'workspace' && event.window === 'workspace') {
        if (event.route !== undefined) { setPreview(null); location.hash = event.route || '' }
        if (event.preview) setPreview(event.preview)
      }
    }
    if (event.type === 'workspace-changed') window.dispatchEvent(new Event('mrmak-workspace-changed'))
    events.forEach(listener => listener(event))
  }
  socket.onclose = () => {
    if (leaving) return
    update({ connected: false })
    clearTimeout(reconnectTimer)
    reconnectTimer = window.setTimeout(connect, 1500)
    events.forEach(listener => listener({ type: 'disconnected' }))
  }
  socket.onerror = () => socket?.close()
}

// Exposing a capability through a DOM attribute would give report pages access to it.
// It lives only in this UI origin, which is separate from the report server.
window.addEventListener('pagehide', () => { leaving = true; socket?.close(); clearTimeout(reconnectTimer) })

export async function transcribeDesktopAudio(recording: import('../mobile/voice-drafts').VoiceDraft, signal: AbortSignal): Promise<{ text: string }> {
  const response = await fetch('/api/transcribe', { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': recording.audio.type, 'X-Transcription-Id': recording.id }, body: recording.audio, signal: anySignal([signal, AbortSignal.timeout(270000)]) })
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || tNow('client.transcribeFailed'))
  return result
}
export async function speakDesktopText(sessionId: string, voice: string, text: string, signal: AbortSignal): Promise<ArrayBuffer> {
  const response = await fetch(`/api/sessions/${sessionId}/speak`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ voice, text }), signal })
  if (!response.ok) { const result = await response.json().catch(() => ({})); throw new Error(result.error || tNow('client.speechFailed')) }
  return response.arrayBuffer()
}
