import { lazy, Suspense, useEffect } from 'react'
import App from '../App'
import { dismissError, sendEvent, startDesktop, surface, useDesktop, windowAction } from './client'
import FilesRail, { FilePreview } from './FilesRail'
import { Icon } from './Icons'
import MakLogo from '../components/MakLogo'
import { useT } from '../lib/i18n'
import './desktop.css'

const Chats = lazy(() => import('./Chats'))
const TalkToBento = lazy(() => import('./VoiceDock'))

export default function DesktopApp() {
  const { t, serviceMessage } = useT()
  const state = useDesktop()
  useEffect(() => {
    startDesktop()
    if (surface === 'chats') {
      document.querySelector('link[rel="icon"]')?.setAttribute('href', '/assets/bento-chats-32.png')
    }
  }, [])
  useEffect(() => {
    if (surface !== 'workspace' || !state.connected) return
    const route = () => sendEvent({ type: 'workspace-route', route: location.hash })
    route()
    window.addEventListener('hashchange', route)
    return () => window.removeEventListener('hashchange', route)
  }, [state.connected])
  const errorText = state.error ? serviceMessage(state.error) : null
  if (!state.ready) return <div className="desktop-boot"><MakLogo size={70} variant={surface === 'chats' ? 'chats' : 'workspace'} /><h1>{t('brand.name')}</h1><p>{errorText || t('desktop.openingWorkspace')}</p>{errorText && <button className="desk-secondary" onClick={() => startDesktop()}>{t('common.reconnect')}</button>}</div>
  let content
  if (surface === 'chats') {
    content = <Suspense fallback={<div className="desktop-boot"><MakLogo size={50} variant="chats" /></div>}><Chats /></Suspense>
  } else if (surface === 'talk') {
    content = <Suspense fallback={null}><TalkToBento /></Suspense>
  } else {
    content = <>
      <div className="workspace-surface"><App />{state.preview && <FilePreview file={state.preview} />}</div>
      <FilesRail />
      <button className="desk-secondary talk-workspace-launcher" aria-description={state.notifications.length ? t('notifications.badge', { count: state.notifications.length }) : undefined} onClick={() => windowAction('talk')}>
        <Icon name="mic" size={17} />{t('voice.talkToBento')}{state.voice.owner && <i className="talk-launch-indicator" />}{state.notifications.length > 0 && <span className="voice-notification-count" aria-hidden="true">{state.notifications.length > 99 ? '99+' : state.notifications.length}</span>}
      </button>
    </>
  }
  return <div className={`desktop-root ${surface}-root`}>
    {content}
    {errorText && <div className="desktop-error" role="alert"><span>{errorText}</span><button onClick={dismissError} aria-label={t('desktop.dismissError')}><Icon name="close" size={16} /></button></div>}
    {!state.connected && <div className="desktop-offline">{t('desktop.reconnectingService')}</div>}
  </div>
}
