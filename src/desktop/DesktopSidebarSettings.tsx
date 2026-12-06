import { useState } from 'react'
import { useT } from '../lib/i18n'
import { api, useDesktop } from './client'
import type { DesktopSidebarSide } from './types'

export default function DesktopSidebarSettings() {
  const { t } = useT()
  const { connected, sidebar } = useDesktop()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)

  async function configure(enabled: boolean, side: DesktopSidebarSide) {
    setBusy(true)
    setError(false)
    try { await api('/native/sidebar', { enabled, side }) }
    catch { setError(true) }
    finally { setBusy(false) }
  }

  return <section>
    <h3>{t('sidebar.heading')}</h3>
    {sidebar.available ? <>
      <label className="setting-toggle">
        <span>{t('sidebar.enable')}<small>{t('sidebar.hint')}</small></span>
        <input type="checkbox" checked={sidebar.enabled} disabled={!connected || busy}
          onChange={event => void configure(event.target.checked, sidebar.side)} />
      </label>
      <label>{t('sidebar.side')}
        <select value={sidebar.side} disabled={!connected || busy}
          onChange={event => void configure(sidebar.enabled, event.target.value as DesktopSidebarSide)}>
          <option value="left">{t('sidebar.left')}</option>
          <option value="right">{t('sidebar.right')}</option>
        </select>
      </label>
      {(error || sidebar.error) && <p className="desk-error-inline" role="alert">{t('sidebar.changeFailed')}</p>}
    </> : <p>{t('sidebar.unavailable')}</p>}
  </section>
}
