import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { api, applyCoordinatorConversation, clientId, desktopState, onServiceEvent, reportError, useDesktop } from './client'
import { liveVoice } from './live'
import { Icon, ListeningEar, Nose } from './Icons'
import CoordinatorContext from './CoordinatorContext'
import MakComposer from './MakComposer'
import MakImages from './MakImages'
import type { BentoNotification, Operation, ServiceEvent } from './types'
import { localizeEffort, useT } from '../lib/i18n'

const talkWidgets = [
  { id: 'conversation', label: 'voice.tabConversation' },
  { id: 'context', label: 'voice.tabContext' },
  { id: 'notifications', label: 'notifications.title' },
] as const

type TalkWidget = typeof talkWidgets[number]['id']
type ConversationAction = 'stop' | 'reset' | 'new'
const actionLabels = {
  stop: { label: 'voice.stopRequest', hint: 'voice.stopRequestHint', feedback: 'voice.requestStopped' },
  reset: { label: 'voice.resetContext', hint: 'voice.resetContextHint', feedback: 'voice.contextReset' },
  new: { label: 'voice.newConversation', hint: 'voice.newConversationHint', feedback: 'voice.conversationStarted' },
} as const

export default function TalkToBento() {
  const { lang, t, serviceMessage } = useT()
  const state = useDesktop()
  const live = useSyncExternalStore(liveVoice.subscribe, liveVoice.snapshot)
  const mascotVisible = state.settings.showTalkMascot !== false
  const [dictating, setDictating] = useState(false)
  const [tab, setTab] = useState<TalkWidget>('conversation')
  const docked = state.sidebar.docked
  const visibleTab = docked && tab === 'notifications' ? 'conversation' : tab
  const [undocking, setUndocking] = useState(false)
  const [sending, setSending] = useState(false)
  const [controlling, setControlling] = useState(false)
  const [feedback, setFeedback] = useState<ConversationAction | null>(null)
  const [controlError, setControlError] = useState('')
  const pending = useRef<{ controller: AbortController; revision: number } | null>(null)
  const bottom = useRef<HTMLDivElement>(null)
  const composer = useRef<HTMLTextAreaElement>(null)
  const focusAfterReview = useRef(false)
  const { conversationId, contextRevision } = state.coordinatorConversation
  const previousVoice = state.voiceHistory[state.voiceHistory.length - 1]
  const active = ['live', 'connecting', 'closing'].includes(live.status)
  const working = sending || ['working', 'connecting'].includes(state.coordinator)
  const speaking = live.status === 'live' && live.speaking
  const listening = live.status === 'live' && !speaking && !live.thinking && !working
  const connecting = live.status === 'connecting'
  const closing = live.status === 'closing'
  const otherVoice = state.voice.owner && state.voice.owner.clientId !== clientId
  const thinking = working || live.thinking
  const assistantState = speaking ? 'speaking' : thinking ? 'thinking' : listening ? 'listening' : 'idle'
  const status = speaking ? t('windows.speaking') : thinking ? t('windows.thinking') : listening ? t('voice.listening') : connecting ? t('voice.connecting') : closing ? t('voice.finishing')
    : state.coordinator === 'offline' ? t('voice.coordinatorOffline') : t('voice.atYourService')

  useEffect(() => {
    document.title = t('voice.talkToBento')
  }, [t])
  useEffect(() => {
    const hidden = () => liveVoice.close()
    window.addEventListener('mrmak-talk-hidden', hidden)
    return () => window.removeEventListener('mrmak-talk-hidden', hidden)
  }, [])
  useEffect(() => onServiceEvent(event => {
    if (event.type === 'disconnected') liveVoice.disconnect()
    if (event.type === 'coordinator-stopped') pending.current?.controller.abort()
    if (['session', 'selection', 'connected'].includes(event.type)) liveVoice.context()
  }), [])
  useEffect(() => {
    liveVoice.syncConversation(state.coordinatorConversation)
    if (pending.current && pending.current.revision !== contextRevision) pending.current.controller.abort()
  }, [state.coordinatorConversation, contextRevision])
  useEffect(() => {
    if (visibleTab === 'conversation') bottom.current?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'nearest' })
  }, [live.captions, state.operations, visibleTab])

  useEffect(() => {
    if (focusAfterReview.current && visibleTab === 'conversation' && !sending) {
      focusAfterReview.current = false
      composer.current?.focus()
    }
  }, [visibleTab, sending])

  function toggle() {
    if (active) liveVoice.stop()
    else { setTab('conversation'); void liveVoice.start() }
  }
  async function send(text: string, images: string[], itemId?: string) {
    const controller = new AbortController()
    pending.current = { controller, revision: contextRevision }
    setSending(true); setFeedback(null)
    try {
      const result = await api<Operation>(itemId ? '/notifications/review' : '/coordinator', { id: crypto.randomUUID(), text, images, itemId, selectedId: state.selectedId, contextRevision }, undefined, { signal: controller.signal })
      if (result.status !== 'completed') throw new Error(result.result || t('voice.requestFailed'))
    } finally {
      if (pending.current?.controller === controller) { pending.current = null; setSending(false) }
    }
  }
  async function review(item: BentoNotification) {
    focusAfterReview.current = true
    setTab('conversation'); setControlError('')
    try { await send(t('notifications.review', { number: item.ref }), [], item.id) }
    catch (error) { if (!(error instanceof DOMException && error.name === 'AbortError')) setControlError(String(error instanceof Error ? error.message : error)) }
  }
  async function control(action: ConversationAction) {
    setControlling(true); setControlError(''); setFeedback(null)
    try {
      const snapshot = await api<ServiceEvent>('/coordinator/conversation', { action, contextRevision })
      applyCoordinatorConversation(snapshot)
      liveVoice.syncConversation(desktopState().coordinatorConversation)
      pending.current?.controller.abort()
      setTab('conversation')
      setFeedback(action)
    } catch (error) { setControlError(error instanceof Error ? error.message : String(error)) }
    finally { setControlling(false) }
  }

  async function unpin() {
    setUndocking(true)
    setControlError('')
    try { await api('/native/sidebar', { enabled: false, side: state.sidebar.side }) }
    catch { setControlError(t('sidebar.changeFailed')) }
    finally { setUndocking(false) }
  }

  const notifications = <TalkNotifications docked={docked} disabled={!state.connected || sending || controlling} onReview={review} />

  return <section className={`voice-panel talk-panel${docked ? ' desktop-sidebar' : ''}`} aria-label={t('voice.panelAria')} data-voice-status={live.status} data-assistant-state={assistantState}>
      <header>
        <span className="talk-heading">
          {mascotVisible && <Nose size={45} />}
          <span><strong>{t('voice.talkToBento')}</strong><small className={listening ? 'voice-status-listening' : ''}>{listening && <ListeningEar size={13} />}{status}</small></span>
        </span>
        <div className="talk-header-actions">
          <label className="talk-mascot-toggle"><input type="checkbox" checked={mascotVisible} disabled={!state.connected} onChange={event => api('/settings', { showTalkMascot: event.target.checked }).catch(reportError)} />{t('windows.mascot')}</label>
          {docked && <button className="desk-icon" aria-label={t('sidebar.unpin')} title={t('sidebar.unpin')}
            disabled={!state.connected || undocking} onClick={() => void unpin()}><Icon name="close" size={16} /></button>}
        </div>
      </header>
      <div className="voice-tabs">
        {talkWidgets.filter(widget => !docked || widget.id !== 'notifications').map(widget => <button key={widget.id} className={visibleTab === widget.id ? 'selected' : ''}
          aria-pressed={visibleTab === widget.id} onClick={() => setTab(widget.id)}>
          {t(widget.label)}
          {widget.id === 'notifications' && state.notifications.length > 0 && <span>{state.notifications.length}</span>}
        </button>)}
      </div>
      <div className="coordinator-actions">
        {(['new', 'reset', ...(working ? ['stop'] as const : [])] as const).map(action =>
          <button className="desk-secondary" key={action} title={t(actionLabels[action].hint)} disabled={!state.connected || controlling} onClick={() => void control(action)}>{t(actionLabels[action].label)}</button>)}
      </div>
      <div className="voice-settings">
        <label>Codex<select aria-label={t('settings.coordinatorReasoning')} value={state.settings.coordinatorEffort || 'medium'} onChange={event => api('/settings', { coordinatorEffort: event.target.value }).catch(reportError)}>
          <option value="medium">{localizeEffort(lang, 'medium')}</option><option value="high">{localizeEffort(lang, 'high')}</option>
        </select></label><span>{t('voice.codexSubscription')}</span>
      </div>
      {feedback && <p className="coordinator-feedback" role="status">{t(actionLabels[feedback].feedback)}</p>}
      {controlError && <div className="voice-error" role="alert"><span>{serviceMessage(controlError)}</span><button className="desk-icon" aria-label={t('voice.dismissError')} onClick={() => setControlError('')}><Icon name="close" size={14} /></button></div>}
      <div className="voice-messages" aria-live={visibleTab === 'conversation' ? 'polite' : undefined}>
        {visibleTab === 'context' && <CoordinatorContext />}
        {visibleTab === 'conversation' && <>
          {live.captions.length === 0 && state.operations.length === 0 && <div className="voice-welcome">
            <p>{t('voice.welcomeLine1')}<br />{t('voice.welcomeLine2')}</p><span>{t('voice.welcomeEx1')}<br />{t('voice.welcomeEx2')}</span>
          </div>}
          {state.operations.slice(-15).map(operation => <div key={operation.id} className="mak-exchange">
            <p className="caption user"><span>{t('common.you')}</span>{operation.text}</p>
            {!!operation.images?.length && <MakImages paths={operation.images} />}
            <p className={`caption assistant ${operation.status !== 'completed' ? 'failed' : ''}`}><span>{t('brand.name')}</span>{operation.result ? serviceMessage(operation.result) : t('voice.working')}</p>
            {operation.notificationDetail && <blockquote className="notification-detail"><small>{t('notifications.origin')}</small><span>{operation.notificationDetail}</span></blockquote>}
          </div>)}
          {!live.captions.length && previousVoice && <details className="previous-voice"><summary>{t('voice.previousVoice')}</summary>{previousVoice.captions.map((caption, index) =>
            <p key={index} className={`caption ${caption.role}`}><span>{caption.role === 'user' ? t('common.you') : t('brand.name')}</span>{caption.text}</p>)}</details>}
          {live.captions.map((caption, index) => <p key={`${caption.start}-${index}`} className={`caption ${caption.role}`}><span>{caption.role === 'user' ? t('common.you') : t('brand.name')}</span>{caption.text}</p>)}
          {working && <p className="voice-working"><i /><i /><i />{t('voice.checkingWorkspace')}</p>}
          <div ref={bottom} />
        </>}
        {visibleTab === 'notifications' && notifications}
      </div>
      {live.error && <div className="voice-error" role="alert"><span>{serviceMessage(live.error)}</span><button className="desk-icon" aria-label={t('voice.dismissError')} onClick={() => liveVoice.dismissError()}><Icon name="close" size={14} /></button></div>}
      {!live.audible && <button className="desk-secondary" onClick={() => liveVoice.enablePlayback()}>{t('voice.enableSpeaker')}</button>}
      {otherVoice && <div className="voice-hint">{t('windows.voiceInUse')}</div>}
      <div hidden={visibleTab !== 'conversation'}><MakComposer key={conversationId} connected={state.connected} sending={sending || controlling} live={active || !!otherVoice} onDictating={setDictating} onSend={send} inputRef={composer} /></div>
      {docked && notifications}
      <div className="talk-footer">
        <button className="desk-secondary talk-voice-button" aria-label={active ? t('voice.stopVoiceAria') : t('voice.startVoiceAria')} aria-pressed={active} onClick={toggle} disabled={!!otherVoice || !state.connected || controlling || closing || dictating}>
          <Icon name={active ? 'stop' : 'mic'} size={16} />{active ? t('voice.stopVoiceAria') : t('voice.startVoiceAria')}
        </button>
      </div>
    </section>
}


function TalkNotifications({ docked, disabled, onReview }: { docked: boolean; disabled: boolean; onReview: (item: BentoNotification) => Promise<void> }) {
  const { t, time } = useT()
  const state = useDesktop()
  return <section className={docked ? 'talk-sidebar-notifications' : undefined} aria-label={t('notifications.title')}>
    {docked && <h2>{t('notifications.title')}{state.notifications.length > 0 && <span>{state.notifications.length}</span>}</h2>}
    <p className="notification-hint">{t('notifications.hint')}</p>
    {state.notifications.length === 0 && <p className="desk-muted">{t('notifications.empty')}</p>}
    <ul className="notification-list">
      {state.notifications.map(item => <li key={item.id}>
        <button className="activity-item" disabled={disabled} onClick={() => void onReview(item)}>
          <Icon name="bell" size={16} />
          <span><strong>{item.ref}. {item.title || t('notifications.untitled')}</strong><small>{item.app} · {t(`notifications.${item.kind}`)}</small></span>
          {item.at && <time dateTime={item.at}>{time(item.at)}</time>}
        </button>
      </li>)}
    </ul>
    {!!state.notices.length && <details className="notification-recent"><summary>{t('voice.tabActivity')}</summary>
      {[...state.notices].reverse().map(notice => <button className="activity-item" key={notice.id} onClick={() => api(`/sessions/${notice.sessionId}/focus`, {}).catch(reportError)}>
        <Icon name="bell" size={16} /><span><strong>{notice.name}</strong><small>{notice.text}</small></span><time>{time(notice.at)}</time>
      </button>)}
    </details>}
  </section>
}
