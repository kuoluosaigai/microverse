import { lazy, Suspense, useState, useEffect, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { message } from 'antd'
import { useTranslation } from 'react-i18next'
import { startPolling } from '../utils/polling'
import EditorialShell from '../components/EditorialShell'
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
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [startingId, setStartingId] = useState(null)
  const [dialog, setDialog] = useState(null)
  const selectedApp = dialog && apps.find(app => app.id === dialog.id)

  const translation = useRef(t)
  useEffect(() => { translation.current = t }, [t])

  const poller = useRef(null)
  const refreshApps = () => poller.current?.refresh()

  useEffect(() => {
    poller.current = startPolling(async (signal, mode) => {
      if (mode === 'refresh') setRefreshing(true)
      try {
        const data = await getAllApps(signal)
        if (!signal.aborted) setApps(data)
      } catch (error) {
        if (signal.aborted) return
        if (mode !== 'silent') message.error(translation.current('messages.operationFailed'))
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
    try {
      await restoreApp(file)
      message.success(t('messages.restoreDone'))
      await refreshApps()
    } catch (err) {
      message.error(err.response?.data?.error?.message || t('messages.restoreFailed'))
    }
  }

  const runningCount = apps.filter((a) => a.status === 'running').length
  const lead = t('dashboard.lead', { count: apps.length })
  const suffix = runningCount ? ' ' + t('dashboard.runningSuffix', { count: runningCount }) : ''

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
      {!loading && <div className="lead">{lead}{suffix}</div>}

      {loading ? (
        <div className="loading-line">{t('dashboard.loading')}</div>
      ) : apps.length === 0 ? (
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
      ) : (
        <ul className="app-list">
          {apps.map((app, i) => (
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
