import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { api, isDesktop, onServiceEvent, setPreview, useDesktop } from './client'
import type { Preview, ServiceEvent } from './types'
import { isWindows } from './platform'
import { useT, type MessageKey } from '../lib/i18n'
import './mausbot.css'

// Delegate to MausBot: the project action, its job list and the opt-in setting.
// The service owns the CLI, the job record and recovery; this UI only reads
// /api/mausbot/* and follows the 'mausbot-job' event.
export type MausBotStatus = {
  enabled: boolean; installed: boolean; cliVersion: string | null; connected: boolean
  signedIn: boolean; server: string | null; code: string; message: string
}
type Bot = { id: string; name: string; state: string | null }
type Binding = { botId: string; botName: string } | null
type JobStatus = 'queued' | 'running' | 'needs-attention' | 'completed' | 'failed' | 'cancelled'
type Connection = 'ok' | 'unavailable' | 'signed-out' | 'timeout'
export type MausBotJob = {
  id: string; projectPath: string; botId: string; botName: string; sendId: string
  threadId: string | null; since: number | null; brief: string; status: JobStatus; connection: Connection
  message: string; result: string | null; savedPath: string | null; createdAt: string; updatedAt: string
}

const CHANGED = 'mrmak-mausbot-changed'
const active = (job: MausBotJob) => job.status === 'queued' || job.status === 'running' || job.status === 'needs-attention'
const statusKeys: Record<JobStatus, MessageKey> = {
  queued: 'mausbot.status.queued', running: 'mausbot.status.running', 'needs-attention': 'mausbot.status.needs-attention',
  completed: 'mausbot.status.completed', failed: 'mausbot.status.failed', cancelled: 'mausbot.status.cancelled',
}
const connectionKeys: Partial<Record<Connection, MessageKey>> = {
  unavailable: 'mausbot.connection.unavailable', 'signed-out': 'mausbot.connection.signed-out', timeout: 'mausbot.connection.timeout',
}
const samePath = (a: string, b: string) => {
  const clean = (value: string) => { const text = value.replace(/\\/g, '/').replace(/\/+$/, ''); return isWindows ? text.toLowerCase() : text }
  return clean(a) === clean(b)
}
const joinPath = (...parts: string[]) => {
  const separator = isWindows ? '\\' : '/'
  return parts.map((part, index) => (index ? part.replace(/^[\\/]+/, '') : part).replace(/[\\/]+$/, '').replace(/[\\/]/g, separator)).join(separator)
}
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)
const newestFirst = (jobs: MausBotJob[]) => [...jobs].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
const fileName = (path: string) => path.split(/[\\/]/).pop() || path

/** A summary of what stands between the user and a working connection, or null when ready. */
function useStatusNote() {
  const { t } = useT()
  return (status: MausBotStatus | null) => !status ? null
    : !status.installed ? t('mausbot.notInstalled')
      : !status.connected ? t('mausbot.notConnected')
        : !status.signedIn ? t('mausbot.signedOut') : null
}

function useMausBotStatus() {
  const [status, setStatus] = useState<MausBotStatus | null>(null)
  const [error, setError] = useState('')
  const refresh = useCallback(async () => {
    try { setStatus(await api<MausBotStatus>('/mausbot/status')); setError('') }
    catch (reason) { setError(errorText(reason)) }
  }, [])
  useEffect(() => {
    if (!isDesktop) return
    void Promise.resolve().then(refresh)
    const changed = () => { void refresh() }
    window.addEventListener(CHANGED, changed)
    window.addEventListener('focus', changed)
    return () => { window.removeEventListener(CHANGED, changed); window.removeEventListener('focus', changed) }
  }, [refresh])
  return { status, setStatus, error, refresh }
}

/** Settings section: the opt-in toggle and the connection status. */
export function MausBotSettings() {
  const { t, serviceMessage } = useT()
  const { status, setStatus, error: loadError, refresh } = useMausBotStatus()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const note = useStatusNote()(status)
  const enable = async (enabled: boolean) => {
    setBusy(true); setError('')
    try { setStatus(await api<MausBotStatus>('/mausbot/enable', { enabled })); window.dispatchEvent(new Event(CHANGED)) }
    catch (reason) { setError(errorText(reason)) }
    finally { setBusy(false) }
  }
  const check = async () => { setBusy(true); await refresh(); setBusy(false) }
  return <section className="mausbot-settings"><h3>{t('mausbot.name')}</h3>
    <label className="setting-toggle"><span>{t('mausbot.enableLabel')}<small>{t('mausbot.enableDesc')}</small></span><input type="checkbox" checked={!!status?.enabled} disabled={busy || !status} onChange={event => void enable(event.target.checked)} /></label>
    {!status && !loadError && <p>{t('mausbot.checking')}</p>}
    {status?.enabled && <div className="mausbot-connection" role="status">
      <p className={note ? 'mausbot-warn' : 'mausbot-ok'}>{note || t('mausbot.ready')}</p>
      {status.message && <p>{serviceMessage(status.message)}</p>}
      {(status.cliVersion || status.server) && <p className="settings-repo">{[status.cliVersion && t('mausbot.cliVersion', { version: status.cliVersion }), status.server && t('mausbot.server', { server: status.server })].filter(Boolean).join(' · ')}</p>}
      <button type="button" className="desk-secondary" disabled={busy} onClick={() => void check()}>{busy ? t('mausbot.checking') : t('mausbot.checkAgain')}</button>
    </div>}
    {(error || loadError) && <p className="desk-error-inline" role="alert">{serviceMessage(error || loadError)}</p>}
  </section>
}

/** The project action in the Workspace top bar. Hidden until MausBot is turned on in Settings. */
export default function MausBotAction({ folder, title }: { folder: string; title: string }) {
  const { t } = useT()
  const { repo } = useDesktop()
  const { status } = useMausBotStatus()
  const [open, setOpen] = useState(false)
  const [jobs, setJobs] = useState<MausBotJob[]>([])
  const [binding, setBinding] = useState<Binding>(null)
  const [loadError, setLoadError] = useState('')
  const path = repo ? joinPath(repo, 'workspace', folder) : ''
  const enabled = isDesktop && !!status?.enabled && !!path
  const generation = useRef(0)
  const invalidate = useCallback(() => { generation.current++ }, [])
  const load = useCallback(async () => {
    if (!path) return
    const request = ++generation.current
    try {
      const value = await api<{ binding: Binding; jobs: MausBotJob[] }>(`/mausbot/project?path=${encodeURIComponent(path)}`)
      if (request !== generation.current) return
      setBinding(value.binding); setJobs(newestFirst(value.jobs || [])); setLoadError('')
    } catch (reason) { if (request === generation.current) setLoadError(errorText(reason)) }
  }, [path])
  useEffect(() => {
    if (!enabled) return
    // Refetch on mount and after a reconnect so a reopened Bento shows recovered jobs.
    void Promise.resolve().then(load)
    const off = onServiceEvent((event: ServiceEvent & { job?: MausBotJob }) => {
      if (event.type === 'connected') { void load(); return }
      const job = event.type === 'mausbot-job' ? event.job : undefined
      if (!job || !samePath(job.projectPath, path)) return
      setJobs(current => newestFirst([job, ...current.filter(item => item.id !== job.id)]))
    })
    return () => { invalidate(); off() }
  }, [enabled, load, path, invalidate])
  if (!enabled) return null
  const running = jobs.filter(active).length
  const attention = jobs.some(job => job.status === 'needs-attention')
  return <>
    <button type="button" className={`mausbot-action ${attention ? 'attention' : ''}`} aria-haspopup="dialog" aria-expanded={open} title={t('mausbot.delegateTitle')} onClick={() => setOpen(true)}>
      {t('mausbot.delegate')}{running > 0 && <span className="mausbot-count">{t('mausbot.activeCount', { count: running })}</span>}
    </button>
    {open && <MausBotDialog title={title} path={path} status={status} binding={binding} jobs={jobs} loadError={loadError}
      onBinding={setBinding} onJob={job => setJobs(current => newestFirst([job, ...current.filter(item => item.id !== job.id)]))} onClose={() => setOpen(false)} />}
  </>
}

function MausBotDialog({ title, path, status, binding, jobs, loadError, onBinding, onJob, onClose }: {
  title: string; path: string; status: MausBotStatus | null; binding: Binding; jobs: MausBotJob[]; loadError: string
  onBinding: (binding: Binding) => void; onJob: (job: MausBotJob) => void; onClose: () => void
}) {
  const { t, serviceMessage } = useT()
  const dialog = useRef<HTMLDialogElement>(null)
  const note = useStatusNote()(status)
  const [bots, setBots] = useState<Bot[] | null>(null)
  const [botsError, setBotsError] = useState('')
  const [choice, setChoice] = useState('')
  const [changing, setChanging] = useState(false)
  const [bindBusy, setBindingBusy] = useState(false)
  const [brief, setBrief] = useState(() => t('mausbot.defaultBrief'))
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  // One request ID per brief submission. A failed or interrupted request reuses it,
  // so the service returns the same job instead of creating a second one.
  const pendingRequest = useRef<{ brief: string; botId: string; id: string } | null>(null)
  const [retrying, setRetrying] = useState(false)
  const sendLock = useRef(false)
  useEffect(() => { const node = dialog.current; node?.showModal(); return () => node?.close() }, [])
  const loadBots = useCallback(async () => {
    setBotsError('')
    try { const value = await api<{ bots: Bot[] }>('/mausbot/bots'); setBots(value.bots || []); setChoice(current => current || value.bots?.[0]?.id || '') }
    catch (reason) { setBots([]); setBotsError(errorText(reason)) }
  }, [])
  const choosing = !binding || changing
  useEffect(() => { if (choosing && bots === null) void Promise.resolve().then(loadBots) }, [choosing, bots, loadBots])
  const bind = async () => {
    if (!choice || bindBusy) return
    setBindingBusy(true); setError('')
    try { onBinding(await api<NonNullable<Binding>>('/mausbot/project/bind', { path, botId: choice })); setChanging(false) }
    catch (reason) { setError(errorText(reason)) }
    finally { setBindingBusy(false) }
  }
  const unbind = async () => {
    if (bindBusy) return
    setBindingBusy(true); setError('')
    try { await api('/mausbot/project/unbind', { path }); onBinding(null); setChanging(false) }
    catch (reason) { setError(errorText(reason)) }
    finally { setBindingBusy(false) }
  }
  const send = async () => {
    const text = brief.trim()
    if (!binding || !text || sendLock.current) return
    sendLock.current = true; setSending(true); setError('')
    const previous = pendingRequest.current
    const request = previous && previous.brief === text && previous.botId === binding.botId ? previous : { brief: text, botId: binding.botId, id: crypto.randomUUID() }
    pendingRequest.current = request
    try { onJob(await api<MausBotJob>('/mausbot/jobs', { path, brief: text, requestId: request.id })); pendingRequest.current = null; setRetrying(false) }
    catch (reason) { setError(errorText(reason)); setRetrying(true) }
    finally { sendLock.current = false; setSending(false) }
  }
  const busy = bindBusy || sending
  return createPortal(<dialog ref={dialog} className="mausbot-dialog" aria-label={t('mausbot.dialogAria', { title })} aria-busy={busy}
    onCancel={event => { event.preventDefault(); if (!sending) onClose() }} onKeyDown={event => event.stopPropagation()}>
    <div className="mausbot-heading"><div><span>{t('mausbot.name')}</span><h2>{t('mausbot.delegate')}</h2><p title={path}>{t('mausbot.projectLine', { title })}</p></div>
      <button type="button" aria-label={t('mausbot.close')} disabled={sending} onClick={onClose}>×</button></div>
    {note && <p className="mausbot-banner" role="status">{note}{status?.message ? ` ${serviceMessage(status.message)}` : ''}</p>}

    <section className="mausbot-block"><h3>{t('mausbot.botHeading')}</h3>
      {binding && !changing ? <div className="mausbot-bound"><p>{t('mausbot.boundTo', { bot: binding.botName || binding.botId })}</p>
        <button type="button" disabled={busy} onClick={() => { setChanging(true); setChoice(binding.botId) }}>{t('mausbot.changeBot')}</button></div>
        : <div className="mausbot-choose">
          {bots === null ? <p className="mausbot-muted">{t('mausbot.botLoading')}</p>
            : bots.length ? <label>{t('mausbot.chooseBot')}<select value={choice} disabled={busy} onChange={event => setChoice(event.target.value)}>{bots.map(bot => <option key={bot.id} value={bot.id}>{bot.name || bot.id}{bot.state ? ` · ${bot.state}` : ''}</option>)}</select></label>
              : <p className="mausbot-muted">{botsError ? serviceMessage(botsError) : t('mausbot.noBots')}</p>}
          <div className="mausbot-row">
            {!!bots?.length && <button type="button" className="mausbot-primary" disabled={busy || !choice} onClick={() => void bind()}>{t('mausbot.useBot')}</button>}
            <button type="button" disabled={busy} onClick={() => { setBots(null) }}>{t('mausbot.refreshBots')}</button>
            {binding && <button type="button" disabled={busy} onClick={() => setChanging(false)}>{t('common.cancel')}</button>}
            {binding && <button type="button" disabled={busy} onClick={() => void unbind()}>{t('mausbot.unbind')}</button>}
          </div>
        </div>}
    </section>

    <form className="mausbot-block" onSubmit={event => { event.preventDefault(); void send() }}><h3>{t('mausbot.briefHeading')}</h3>
      <textarea aria-label={t('mausbot.briefAria')} value={brief} rows={5} maxLength={20000} disabled={sending} onChange={event => setBrief(event.target.value)} />
      <p className="mausbot-target">{binding ? t('mausbot.target', { bot: binding.botName || binding.botId }) : t('mausbot.chooseBotFirst')}</p>
      <button type="submit" className="mausbot-primary" disabled={!binding || !brief.trim() || sending || changing}>{sending ? t('mausbot.sending') : t('mausbot.send', { bot: binding?.botName || binding?.botId || t('mausbot.name') })}</button>
      {retrying && !sending && error && <p className="mausbot-muted">{t('mausbot.retrySameRequest')}</p>}
    </form>
    {error && <p className="mausbot-error" role="alert">{serviceMessage(error)}</p>}

    <section className="mausbot-block"><h3>{t('mausbot.jobsHeading')}</h3>
      {loadError && <p className="mausbot-error" role="alert">{serviceMessage(loadError)}</p>}
      {!jobs.length && !loadError && <p className="mausbot-muted">{t('mausbot.noJobs')}</p>}
      <ul className="mausbot-jobs">{jobs.map(job => <JobRow key={job.id} job={job} onJob={onJob} onOpened={onClose} />)}</ul>
    </section>
  </dialog>, document.body)
}

function JobRow({ job, onJob, onOpened }: { job: MausBotJob; onJob: (job: MausBotJob) => void; onOpened: () => void }) {
  const { t, dateTime, serviceMessage } = useT()
  const [busy, setBusy] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [error, setError] = useState('')
  const run = async (action: () => Promise<void>) => {
    if (busy) return
    setBusy(true); setError('')
    try { await action() } catch (reason) { setError(errorText(reason)) } finally { setBusy(false) }
  }
  const open = async (path: string) => { setPreview(await api<Preview>(`/preview?path=${encodeURIComponent(path)}`)); onOpened() }
  const cancel = () => run(async () => { setConfirming(false); onJob(await api<MausBotJob>('/mausbot/jobs/cancel', { id: job.id })) })
  const retry = () => run(async () => { onJob(await api<MausBotJob>('/mausbot/jobs/retry', { id: job.id })) })
  const save = () => run(async () => {
    const saved = await api<{ path: string; name: string }>('/mausbot/jobs/save', { id: job.id })
    onJob({ ...job, savedPath: saved.path })
    await open(saved.path)
  })
  const connectionNote = job.connection !== 'ok' ? connectionKeys[job.connection] : undefined
  const canRetry = job.status === 'failed' || (job.connection !== 'ok' && job.status !== 'completed' && job.status !== 'cancelled')
  return <li className={`mausbot-job ${job.status}`} data-job-id={job.id}>
    <div className="mausbot-job-title"><span className={`mausbot-badge ${job.status}`}>{t(statusKeys[job.status])}</span>
      <small>{t('mausbot.jobMeta', { bot: job.botName || job.botId, time: dateTime(job.createdAt) })}</small></div>
    <p className="mausbot-brief" title={job.brief}>{job.brief}</p>
    {job.status === 'needs-attention' && <p className="mausbot-attention">{t('mausbot.approveInApp')}</p>}
    {connectionNote && <p className="mausbot-note">{t(connectionNote)}</p>}
    {job.message && <p className="mausbot-note">{serviceMessage(job.message)}</p>}
    {job.status === 'completed' && !job.result && <p className="mausbot-note">{t('mausbot.noResult')}</p>}
    {job.savedPath && <p className="mausbot-note mausbot-path" title={job.savedPath}>{t('mausbot.savedAt', { path: job.savedPath })}</p>}
    {confirming ? <div className="mausbot-row mausbot-confirm" role="group" aria-label={t('mausbot.cancelConfirm')}><span>{t('mausbot.cancelConfirm')}</span>
      <button type="button" className="mausbot-danger" disabled={busy} onClick={() => void cancel()}>{t('mausbot.cancelYes')}</button>
      <button type="button" disabled={busy} onClick={() => setConfirming(false)}>{t('mausbot.cancelNo')}</button></div>
      : <div className="mausbot-row">
        {job.status === 'completed' && job.result && !job.savedPath && <button type="button" className="mausbot-primary" disabled={busy} onClick={() => void save()}>{t('mausbot.saveResult')}</button>}
        {job.savedPath && <button type="button" disabled={busy} onClick={() => void run(() => open(job.savedPath!))}>{t('mausbot.openSaved', { name: fileName(job.savedPath) })}</button>}
        {canRetry && <button type="button" disabled={busy} onClick={() => void retry()}>{job.connection === 'timeout' && job.status !== 'failed' ? t('mausbot.checkAgain') : t('mausbot.retry')}</button>}
        {active(job) && <button type="button" disabled={busy} onClick={() => setConfirming(true)}>{t('mausbot.cancel')}</button>}
      </div>}
    {error && <p className="mausbot-error" role="alert">{serviceMessage(error)}</p>}
  </li>
}
