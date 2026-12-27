import { useEffect, useState } from 'react'
import { Drawer } from 'antd'
import { useTranslation } from 'react-i18next'
import { startPolling } from '../utils/polling'
import { getDeployStatus } from '../api/apps'

// v1 has no SSE for deploy logs (spec decision 6): while the drawer is open
// it polls GET /apps/:id/deploy — one endpoint carrying both the job summary
// and the bounded log tail. The poll must stop when the job reaches a terminal
// status and, above all, when the drawer closes.
const POLL_INTERVAL_MS = 2000

function DeployLogDrawer({ appId, appName, open, onClose, afterClose }) {
  const { t } = useTranslation()
  const [job, setJob] = useState(null)
  const [logTail, setLogTail] = useState([])
  // Fatal-stop reason (401/404 etc.). Without it the poller dying silently
  // looks like "the log vanished" instead of a permission/resource failure.
  const [pollError, setPollError] = useState(null)
  useEffect(() => {
    if (!open || appId == null) return
    setJob(null)
    setLogTail([])
    setPollError(null)
    const poller = startPolling(async (signal) => {
      try {
        const data = await getDeployStatus(appId, signal)
        if (signal.aborted) return
        const next = data?.job ?? null
        setJob(next)
        setLogTail(Array.isArray(data?.logTail) ? data.logTail : [])
        return Boolean(next?.live) // retain the final tail and stop
      } catch (err) {
        if (signal.aborted) return
        // Transient network and server errors retry on the next tick.
        if (![400, 401, 403, 404].includes(err.response?.status)) return
        setPollError(err.response?.data?.error?.message || '')
        return false
      }
    }, POLL_INTERVAL_MS)
    return poller.stop
  }, [open, appId])

  const stepLabel = job?.step ? t(`appCard.deploy.step.${job.step}`) : ''

  return (
    <Drawer
      title={`${t('appCard.deploy.drawerTitle')}${appName ? ` — ${appName}` : ''}`}
      placement="right"
      width={640}
      open={open}
      afterOpenChange={visible => { if (!visible) afterClose?.() }}
      onClose={onClose}
    >
      {pollError !== null && (
        <div style={{ marginBottom: 12, color: '#cf1322', fontFamily: 'var(--mono)', fontSize: 12 }}>
          {`✖ ${pollError || t('appCard.deploy.pollError')}`}
        </div>
      )}
      {job && job.live && (
        <div style={{ marginBottom: 12, color: 'var(--accent)', fontFamily: 'var(--mono)', fontSize: 12 }}>
          {`● ${t('appCard.deploy.live')}${stepLabel ? ` · ${stepLabel}` : ''}`}
        </div>
      )}
      {job?.status === 'succeeded' && job.message && <p role="status">⚠ {job.message}</p>}
      {job && !job.live && job.status === 'failed' && (
        <div style={{ marginBottom: 12, color: '#cf1322', fontFamily: 'var(--mono)', fontSize: 12 }}>
          {`✖ ${job.message || '—'}`}
        </div>
      )}
      {logTail.length === 0 ? (
        <div style={{ fontFamily: 'var(--mono)', fontSize: 12, color: 'var(--ink-3)' }}>
          {t('appCard.deploy.logEmpty')}
        </div>
      ) : (
        <pre
          style={{
            margin: 0,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-all',
            fontFamily: 'var(--mono)',
            fontSize: 12,
            lineHeight: 1.7
          }}
        >
          {logTail.join('\n')}
        </pre>
      )}
    </Drawer>
  )
}

export default DeployLogDrawer
