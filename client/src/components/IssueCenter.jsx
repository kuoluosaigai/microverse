import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import ReleaseStatus, { ContinuityStatus } from './ReleaseStatus'
import { getIssues, getSystemVersion } from '../api/system'
import { startPolling } from '../utils/polling'

const UpdateModal = lazy(() => import('./UpdateModal'))

export default function IssueCenter({ onDialog, openDialog, deploying }) {
  const { t } = useTranslation()
  const [report, setReport] = useState(null)
  const [error, setError] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [version, setVersion] = useState(null)
  const [opening, setOpening] = useState(false)
  const poll = useRef(null)
  const active = useRef(false)
  useEffect(() => {
    poll.current = startPolling(async signal => {
      try {
        const result = await getIssues(signal)
        if (!signal.aborted) {
          active.current = result?.releases?.some(row => row.started && !row.finished)
          setReport(result)
          setError(false)
        }
      } catch {
        if (!signal.aborted) setError(true)
      }
    }, () => active.current ? 2000 : 30000)
    return () => poll.current.stop()
  }, [])
  useEffect(() => {
    if (deploying) poll.current.refresh()
  }, [deploying])
  const wasOpen = useRef(false)
  useEffect(() => {
    if (wasOpen.current && !openDialog) poll.current.refresh()
    wasOpen.current = !!openDialog
  }, [openDialog])

  async function handleIssue(item) {
    if (item.appId) return onDialog({ id: item.appId, type: item.action })
    setOpening(true)
    try { setVersion(await getSystemVersion()) }
    catch { setError(true) }
    finally { setOpening(false) }
  }

  if (!report && !error) return null
  return (
    <section className="issue-center" aria-label={t('issues.title')}>
      {report && <button type="button" className={report.items.length ? 'text-link accent' : 'text-link'}
        aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? '−' : '+'} {t('issues.title')} · {report.items.length}
      </button>}
      {error && <span role="alert"> {t('issues.unavailable')} <button type="button" className="text-link"
        onClick={() => poll.current.refresh()}>{t('dashboard.retry')}</button></span>}
      {expanded && report && <>
        <ul>
          {report.items.map(item => {
            const { code, action, volume } = item
            const label = code.startsWith('backup_') && code !== 'backup_overdue'
              ? t('scheduled.' + code.slice(7)) : t(['issues.' + code, 'automation.' + code])
            return <li key={[item.appId, volume, code].join('-')}>
              <strong>{item.name || (volume ? t('issues.' + volume) : 'Microverse')}</strong>
              <span>{label}</span>
              {action !== 'storage' && <button type="button" disabled={opening} className="text-link"
                onClick={() => handleIssue(item)}>{t('issues.' + action)} →</button>}
            </li>
          })}
        </ul>
        <div className="disk-summary">
          {report.disks.filter(d => d.freeMb !== null).map(d => <span key={d.volume}>
            {t('issues.' + d.volume)} · {t('issues.available', d)}
          </span>)}
          {report.snapshots.count !== null && <span>{t('issues.retention', report.snapshots)}</span>}
          <time>{new Date(report.checkedAt).toLocaleTimeString()}</time>
        </div>
        <ContinuityStatus report={report} onRefresh={() => poll.current.refresh()} />
      </>}
      <ReleaseStatus report={report} onDialog={onDialog} />
      {version && <Suspense fallback={<span role="status">{t('common.loading')}</span>}>
        <UpdateModal version={version} onClose={() => { setVersion(null); poll.current.refresh() }} />
      </Suspense>}
    </section>
  )
}
