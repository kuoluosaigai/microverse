import { runRecoveryDrill } from '../api/system'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

export function ReleaseNumbers({ item, now }) {
  const { t } = useTranslation()
  const elapsed = item.durationMs ?? (item.started ? (item.finished || now) - item.started : null)
  return <div className="release-numbers">
    {elapsed != null && <span>{t('release.elapsed')} {Math.max(0, elapsed / 1000).toFixed(1)} s</span>}
    {item.peakCpu != null && <span>{t('release.peak')} CPU {item.peakCpu.toFixed(1)}%</span>}
    {item.peakMemory != null && <span>{t('release.memory')} {(item.peakMemory / 1048576).toFixed(1)} MiB</span>}
    {item.backupAt && <span>{t('release.archive')} <code>microverse-{item.backupAt}.zip</code></span>}
  </div>
}

export default function ReleaseStatus({ report, onDialog }) {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  const releases = report?.releases || []
  if (!releases.length) return null
  const busy = releases.some(r => r.started && !r.finished)
  const now = report.checkedAt
  return <section className="release-overview" aria-label={t('release.title')}>
    <button className="text-link" type="button" aria-expanded={busy || expanded}
      disabled={busy} onClick={() => setExpanded(!expanded)}>
      {busy || expanded ? '−' : '+'} {t('release.title')} · {releases.length}
    </button>
    {(busy || expanded) && releases.map(row => {
      const live = row.status === 'running'
      const phase = live ? row.phase || 'current' : 'stopped'
      const changed = ['observing', 'blocked'].includes(phase)
      const serving = changed ? row.candidate : row.confirmed
      const other = changed || ['draining', 'healthy'].includes(phase) ? row.previous : row.candidate
      return <article key={row.id}>
        <div className="release-head">
          <strong>{row.name}</strong>
          {row.releaseId && <code title={row.releaseId}>#{row.releaseId.slice(0, 8)}</code>}
          <span className="release-phase">{t('release.' + phase)}</span>
          {!!row.cleanupAttempts && <span role="status">{t('release.cleanup', {
            attempts: row.cleanupAttempts, time: new Date(row.retryAt).toLocaleTimeString(),
          })}</span>}
          {live && row.deadline && !row.finished &&
            <span>{t('release.remaining', { seconds: Math.max(0, Math.ceil((row.deadline - now) / 1000)) })}</span>}
          <button type="button" className="text-link"
            onClick={() => onDialog({ id: row.id, type: 'history' })}>{t('issues.history')} →</button>
        </div>
        <div className="release-versions">
          <span>{t(live ? 'release.serving' : 'release.confirmed')}
            <code className={'slot-' + row.color}>{row.color} · {serving?.slice(0, 8) || '—'}</code></span>
          {other && other !== serving && <span>{t(changed || ['draining', 'healthy'].includes(phase)
            ? 'release.previous' : 'release.candidate')} <code>{other.slice(0, 8)}</code></span>}
          {row.staged && <span>{t('release.staged')} <code>{row.staged.slice(0, 8)}</code></span>}
          {row.archiveRevision && <span title={new Date(row.archiveAt).toLocaleString()}>
            {t('release.lastArchive')} {row.archiveCheckedAt && t('scheduled.verified')} <code>{row.archiveRevision.slice(0, 8)}</code>
          </span>}
          {row.connections != null && <span>{t('release.connections', { active: row.connections, old: row.remaining })}</span>}
        </div>
        <ReleaseNumbers item={row} now={now} />
        {row.trace && <ReleaseTimeline trace={row.trace} now={row.finished || now} />}
        {row.gateway && <div className="release-numbers">{t('release.gateway', row.gateway)}</div>}
      </article>
    })}
  </section>
}

export function ReleaseTimeline({ trace, now }) {
  const { t } = useTranslation()
  const capacity = trace.capacity
  return <>
    {capacity && <div className={'release-capacity' + (capacity.warning ? ' accent' : '')}>
      <span>{t('release.capacity', { ...capacity, workerMb: capacity.workerMb ?? '—',
        checkoutMb: (capacity.partial ? '≥' : '') + capacity.checkoutMb })}</span>
      {!!capacity.recentMb && <span> · {t('release.recentDisk', { mb: capacity.recentMb })}</span>}
      {capacity.partial && <strong> · {t('release.partial')}</strong>}
      {capacity.blocked && <strong> · {t('release.blockedCapacity')}</strong>}
      {capacity.warning && !capacity.partial && !capacity.blocked && <strong> · {t('release.lowCapacity')}</strong>}
    </div>}
    <details className="release-trace">
      <summary>{t('release.timeline')}</summary>
      {trace.diskDropMb != null && <div>{t('release.diskDrop', { mb: trace.diskDropMb })}</div>}
      <ol>{trace.stages.map((step, index) => (
        <li key={index}>
          <span>{t(['release.' + step.name, 'appCard.deploy.step.' + step.name])}</span>
          <span>{(Math.max(0, (step.end || now) - step.at) / 1000).toFixed(1)} s</span>
          <span>{step.cpu != null && 'CPU ' + step.cpu + '% · '}{step.memoryMb ?? '—'}&nbsp;MiB</span>
          {step.freeDiskMb != null && <span>{t('release.freeAfter', { ...step, freeMemoryMb: step.freeMemoryMb ?? '—' })}</span>}
        </li>
      ))}</ol>
    </details>
  </>
}

export function ContinuityStatus({ report, onRefresh }) {
  const [drill, setDrill] = useState(null)
  async function run() {
    setDrill('checking')
    try {
      await runRecoveryDrill()
      setDrill('passed')
    } catch (error) {
      setDrill(error.response?.status === 409 ? 'busy' : 'drillError')
    } finally { onRefresh?.() }
  }
  const { t } = useTranslation()
  const data = report.snapshots
  const when = time => time ? new Date(time).toLocaleString() : '—'
  return <>
    {data.hours && <div className="disk-summary">
      <span>{t('release.local', { hours: data.hours })} · {when(data.savedAt)}</span>
      {data.localCheckedAt && <span>{t('release.localCheck')} · {when(data.localCheckedAt)}</span>}
      {data.localRepairedAt && <span>{t('release.localRepair', { n: data.localRepairs })} · {when(data.localRepairedAt)}</span>}
      {data.mirror && <span>{t('issues.mirror')} · {when(data.mirroredAt)}</span>}
      <span>{t('release.verified')} · {when(data.verifiedAt)}</span>
      {data.verifiedSavedAt && <span>{t('release.restoredSnapshot')} · {when(data.verifiedSavedAt)}</span>}
      {data.mirror && <span>{t('release.inspection', { n: data.repairs || 0 })} · {when(data.mirrorCheckedAt)}</span>}
      {data.restores != null && <span>{t('release.restoreCounts', data)}</span>}
      <button type="button" className="text-link" disabled={drill === 'checking'} onClick={run}>{t('release.drill')}</button>
      {drill && <span role="status">{t('release.' + drill)}</span>}
      {data.bundleAt && <span>{t('release.bundle')} · {when(data.bundleAt)}</span>}
    </div>}
    {!!report.deliveries?.length && <div className="delivery-log">
      <strong>{t('release.deliveries')}</strong>
      <ol>{report.deliveries.map((event, index) => (
        <li key={index}>
          <time>{when(event.updated)}</time>
          <span>{event.app || (event.volume ? t('issues.' + event.volume) : 'Microverse')}
            {' · '}{t('release.' + event.event)}</span>
          <span>{t('release.' + event.state)} · {t('release.attempts', { n: event.attempts })}
            {event.due && ' · ' + t('release.next') + ' ' + when(event.due)}</span>
        </li>
      ))}</ol>
    </div>}
  </>
}
