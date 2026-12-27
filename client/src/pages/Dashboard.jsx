import { lazy, Suspense, useState, useEffect, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { message, Modal } from 'antd'
import { useTranslation } from 'react-i18next'
import { releaseState } from '../utils/release-state'
import { startPolling } from '../utils/polling'
import EditorialShell from '../components/EditorialShell'
import IssueCenter from '../components/IssueCenter'
import AppRow from '../components/AppRow'
import LanguageSwitcher from '../components/LanguageSwitcher'
import { useAppConfig } from '../context/AppConfigContext'
import { getAllApps, deleteApp, startApp, stopApp, restoreApp, setAppDefault, clearAppDefault } from '../api/apps'

const AppRowDialog = lazy(() => import('../components/AppRowDialog'))

function Dashboard() {
  const navigate = useNavigate()
  const { t } = useTranslation()
  const appConfig = useAppConfig()
  const [apps, setApps] = useState([])
  const [loadFailed, setLoadFailed] = useState(false)
  const [lastUpdated, setLastUpdated] = useState(null)
  const [query, setQuery] = useState('')
  const [order, setOrder] = useState('')
  const [issuesOnly, setIssuesOnly] = useState(false)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [startingId, setStartingId] = useState(null)
  const [dialog, setDialog] = useState(null)
  const selectedApp = dialog && apps.find(app => app.id === dialog.id)

  const poller = useRef(null)
  const refreshApps = () => poller.current?.refresh()

  useEffect(() => {
    poller.current = startPolling(async (signal, mode) => {
      if (mode === 'refresh') setRefreshing(true)
      try {
        const data = await getAllApps(signal)
        if (!signal.aborted) {
          setApps(data)
          setLoadFailed(false)
          setLastUpdated(new Date())
        }
      } catch (error) {
        if (signal.aborted) return
        setLoadFailed(true)
        console.error('Error loading apps:', error)
      } finally {
        if (!signal.aborted) {
          setLoading(false)
          setRefreshing(false)
        }
      }
    }, 10000)
    return () => poller.current.stop()
  }, [])

  const handleStart = async (appId) => {
    // start now answers 202 the moment the platform claims the deploy job.
    // `startingId` only bridges click → refreshed list; the persistent
    // "deploying" display comes from the server-carried `deploy.live` in the
    // app row (survives a page refresh — a re-mount re-derives it from data).
    setStartingId(appId)
    try {
      await startApp(appId)
      message.success(t('messages.deployStarted'))
      await refreshApps()
    } catch (error) {
      // The server's own texts (busy 409 from DeployJobs.busyMessage, 400
      // pre-flight refusals) are shown as-is; one producer, no local re-wording.
      message.error(error.response?.data?.error?.message || t('messages.operationFailed'))
    } finally {
      setStartingId(null)
    }
  }

  const handleStop = async (appId) => {
    try {
      await stopApp(appId)
      message.success(t('messages.appStopped'))
      await refreshApps()
    } catch (error) {
      message.error(error.response?.data?.error?.message || t('messages.operationFailed'))
    }
  }

  const handleDelete = async (appId, deleteFiles) => {
    try {
      await deleteApp(appId, deleteFiles)
      message.success(t('messages.appDeleted'))
      await refreshApps()
    } catch (error) {
      message.error(error.response?.data?.error?.message || t('messages.operationFailed'))
    }
  }

  const handleToggleDefault = async (app, next) => {
    try {
      if (next) await setAppDefault(app.id)
      else await clearAppDefault(app.id)
      await refreshApps()
    } catch (error) {
      message.error(error.response?.data?.error?.message || t('messages.operationFailed'))
      await refreshApps() // re-sync in case the Switch optimism was wrong
    }
  }

  const fileInputRef = useRef(null)

  const handleRestore = async (e) => {
    const file = e.target.files && e.target.files[0]
    e.target.value = '' // allow re-selecting the same file
    if (!file) return
    if (file.size >= appConfig?.upload?.restoreLimit) {
      message.error(t('messages.restoreLimit', { bytes: (file.size + 1).toLocaleString() }))
      return
    }
    try {
      const info = await restoreApp(file, { preview: true })
      const proceed = await new Promise(resolve => Modal.confirm({
        title: t('scheduled.preview') + ' · ' + info.name,
        content: <div style={{ overflowWrap: 'anywhere' }}>
          <p>{t(info.verified ? 'scheduled.trusted' : 'scheduled.external')}</p>
          <p>{t('release.archive')} · {info.revision || '—'}</p>
          {info.savedAt && <p>{new Date(info.savedAt).toLocaleString()}</p>}
          <code>SHA-256 · {info.sha256}</code>
        </div>,
        okText: t('dashboard.restore'), cancelText: t('common.cancel'),
        onOk: () => resolve(true), onCancel: () => resolve(false)
      }))
      if (!proceed) return
      const restored = await restoreApp(file, { sha256: info.sha256 })
      const tasks = restored.checklist
      Modal.info({
        title: t('messages.restoreDone'),
        width: 530,
        content: (
          <ul style={{ overflowWrap: 'anywhere' }}>
            {tasks?.git && <li>{t('messages.restoreGit')} {tasks.git.url} · {tasks.git.branch}</li>}
            {tasks?.domains.length > 0 && <li>{t('messages.restoreDomains')} {tasks.domains.join(', ')}</li>}
            {tasks?.wasDefault && <li>{t('messages.restoreDefault')}</li>}
            {tasks?.missingEnv.length > 0 && <li>{t('messages.restoreEnv')} {tasks.missingEnv.join(', ')}</li>}
            <li>{t('messages.restoreVerify')}</li>
          </ul>
        )
      })
      await refreshApps()
    } catch (err) {
      message.error(err.response?.data?.error?.message || t('messages.restoreFailed'))
    }
  }

  const runningCount = apps.filter((a) => a.status === 'running').length
  const lead = t('dashboard.lead', { count: apps.length })
  const suffix = runningCount ? ' ' + t('dashboard.runningSuffix', { count: runningCount }) : ''

  const visibleApps = apps.filter(app => {
    const release = releaseState(app)
    const issue = (app.httpHealth && !app.httpHealth.ok) || ['unknown', 'missing'].includes(app.status) || app.lastSampleAt || release.pending || release.cleanup || app.git?.last_status === 'failed' ||
      app.deploy?.status === 'failed' || (app.deploy?.status === 'succeeded' && app.deploy.message)
    return (!issuesOnly || issue) && app.name.toLowerCase().includes(query.trim().toLowerCase())
  })

  if (order) visibleApps.sort((a, b) => (b.metrics?.[order] ?? -1) - (a.metrics?.[order] ?? -1))

  const right = (
    <>
      <button
        className="nav-link"
        onClick={refreshApps}
        disabled={refreshing}
      >
        {t('dashboard.refreshApps')}
      </button>
      <button className="nav-link accent" onClick={() => navigate('/create')}>
        + {t('dashboard.createApp')}
      </button>
      <button className="nav-link" onClick={() => fileInputRef.current && fileInputRef.current.click()}>
        ↥ {t('dashboard.restore')}
      </button>
      {appConfig?.proxyEnabled && (
        <button className="nav-link" onClick={() => navigate('/routes')}>
          {t('proxyRoutes.title')}
        </button>
      )}
      {appConfig?.proxyEnabled && (
        <button className="nav-link" onClick={() => navigate('/domains')}>
          {t('proxyDomains.title')}
        </button>
      )}
      <LanguageSwitcher />
      <input
        ref={fileInputRef}
        type="file"
        accept=".zip"
        style={{ display: 'none' }}
        onChange={handleRestore}
      />
    </>
  )

  return (
    <EditorialShell right={right}>
      {loadFailed && (
        <div role="alert" className="load-alert">
          {t('dashboard.loadFailed')}
          {lastUpdated && ' ' + t('dashboard.stale', { time: lastUpdated.toLocaleTimeString() })}
          <button className="text-link" disabled={refreshing} onClick={refreshApps}>{t('dashboard.retry')}</button>
        </div>
      )}
      {lastUpdated && <div className="lead">{lead}{suffix}</div>}
      {lastUpdated && <IssueCenter deploying={apps.some(a => a.deploy?.live)} openDialog={dialog} onDialog={setDialog} />}
      {apps.length > 0 && (
        <div className="list-tools">
          <input type="search" aria-label={t('dashboard.search')} placeholder={t('dashboard.search')}
            value={query} onChange={e => setQuery(e.target.value)} />
          <select value={order} aria-label={t('dashboard.order')} onChange={e => setOrder(e.target.value)}>
            <option value="">{t('dashboard.latest')}</option>
            <option value="cpu">{t('dashboard.byCpu')}</option>
            <option value="memory">{t('dashboard.byMemory')}</option>
          </select>
          <label><input type="checkbox" checked={issuesOnly} onChange={e => setIssuesOnly(e.target.checked)} />
            {' '}{t('dashboard.issues')}</label>
        </div>
      )}

      {loading ? (
        <div className="loading-line">{t('dashboard.loading')}</div>
      ) : !lastUpdated ? null : apps.length === 0 ? (
        <div className="empty">
          <h2>{t('dashboard.noApps')}</h2>
          <p>{t('dashboard.noAppsDesc')}</p>
          <button
            className="text-link accent"
            style={{ marginTop: 20 }}
            onClick={() => navigate('/create')}
          >
            {t('dashboard.emptyCta')}
          </button>
        </div>
      ) : !visibleApps.length ? (
        <p className="loading-line">{t('dashboard.noMatch')}</p>
      ) : (
        <ul className="app-list">
          {visibleApps.map((app, i) => (
            <AppRow
              key={app.id}
              app={app}
              index={i + 1}
              onStart={handleStart}
              onStop={handleStop}
              onDialog={(type) => setDialog({ type, id: app.id })}
              onToggleDefault={handleToggleDefault}
              startingId={startingId}
            />
          ))}
        </ul>
      )}
      {selectedApp && (
        <Suspense fallback={<div className="loading-line" role="status">{t('common.loading')}</div>}>
          <AppRowDialog
            key={`${dialog.id}:${dialog.type}`}
            type={dialog.type}
            app={selectedApp}
            onDelete={handleDelete}
            onRefresh={refreshApps}
            afterClose={() => setDialog(null)}
          />
        </Suspense>
      )}
    </EditorialShell>
  )
}

export default Dashboard
