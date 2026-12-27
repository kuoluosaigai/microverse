import { useNavigate } from 'react-router-dom'
import { releaseState } from '../utils/release-state'
import { Switch } from 'antd'
import { useTranslation } from 'react-i18next'
import { useAppConfig } from '../context/AppConfigContext'
import { buildAppUrl, buildRootUrl } from '../utils/app-url'

// Mirror of the server's utils/deploy-steps ladder: array order == report
// order == real execution order, so indexOf is a safe "phase N of M" index
// and the denominator drops the `queued`/`done` bookends. Keep in sync with
// the server — a step missing from the i18n tables renders as a raw key.
const DEPLOY_STEPS = ['queued', 'git', 'validate', 'install', 'build', 'nginx', 'launch', 'proxy', 'done']

function AppRow({ app, index, onStart, onStop, onDialog, onToggleDefault, startingId }) {
  const navigate = useNavigate()
  const { t } = useTranslation()
  const appConfig = useAppConfig()
  const isRunning = app.status === 'running'
  const uncertain = app.status === 'unknown'
  // `deploy` is attached by the server to every list/detail app object; the
  // create-app response omits it entirely (undefined, not null) — stay
  // defensive.
  const deploy = app.deploy ?? null
  const release = releaseState(app)
  const trialPhase = ['observing', 'draining'].includes(release.phase)
  const deploying = Boolean(deploy && deploy.live)
  const deployFailedInline = deploy?.status === 'failed'
  const warning = deploy?.status === 'succeeded' && deploy.message
  const stepIndex = deploy && deploy.step ? DEPLOY_STEPS.indexOf(deploy.step) : -1
  const busyTitle = deploying ? t('appCard.deploy.busy') : undefined
  // "Step N of M": the numerator is indexOf(step) WITHOUT +1, because the
  // denominator excludes the `queued`/`done` bookends — the two sides must
  // count the same 7 work phases (git=1 … proxy=7 of 7). The guard is also
  // the assertion that a numerator can never exceed the denominator: the
  // `queued` index (0) would otherwise render "第 1 步" and `done` (8)
  // "第 8 步 / 共 7 步" (unreachable while live — finish() lands step='done'
  // atomically with the terminal status — but pinned by code, not by trust).
  // Unknown/out-of-range steps render no tooltip at all.
  const DEPLOY_WORK_PHASES = DEPLOY_STEPS.length - 2
  const progressTitle =
    stepIndex > 0 && stepIndex <= DEPLOY_WORK_PHASES
      ? t('appCard.deploy.progress', { current: stepIndex, total: DEPLOY_WORK_PHASES })
      : undefined

  const starting = startingId === app.id

  const openPort = () => {
    if (!app.port || !isRunning) return
    // The root-domain default app opens at the base domain (e.g. yourdomain.com),
    // not its {name} subdomain — matches what the reverse proxy actually serves.
    const rootUrl = app.is_default && appConfig?.proxyEnabled
      ? buildRootUrl({ template: appConfig?.appPublicUrlTemplate, proxyBaseDomain: appConfig?.proxyBaseDomain })
      : null
    const url = rootUrl || buildAppUrl(app, appConfig?.appPublicUrlTemplate) || `http://localhost:${app.port}`
    window.open(url, '_blank', 'noopener,noreferrer')
  }

  const typeLabel = t(`appCard.deployTypes.${app.deploy_type}`) || app.deploy_type

  const memShort = (bytes) => {
    if (!bytes && bytes !== 0) return ''
    if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))}K`
    return `${Math.round(bytes / (1024 * 1024))}M`
  }

  return (
    <li className="app-row">
      <div className="num">{String(index).padStart(2, '0')}</div>
      <div>
        <div className="name">{app.name}</div>
        <div className="sub">{typeLabel}</div>
        {app.git && (
          <div className="sub" style={{ textTransform: 'none', marginTop: 2 }}>
            {release.observing || app.git.staged_commit ? t('release.confirmed') + ' · ' : 'git · '}
            {app.git.deployed_commit ? app.git.deployed_commit.slice(0, 8) : '—'}
            {app.git.last_status === 'update_available' && (
              <span
                style={{
                  color: 'var(--accent)',
                  border: '1px solid var(--accent)',
                  borderRadius: 3,
                  padding: '1px 6px',
                  marginLeft: 8
                }}
              >
                {t('appCard.gitUpdateAvailable')}
              </span>
            )}
          </div>
        )}
        {app.httpHealth && (
          <div className={app.httpHealth.ok ? 'sub' : 'sub issue'} title={new Date(app.httpHealth.ts).toLocaleString()}>
            HTTP {app.httpHealth.detail}
            {!app.httpHealth.ok && ' · ' + t(app.httpHealth.ok === null ? 'appCard.checkStale' : 'appCard.checkFailed')}
          </div>
        )}
        {app.git?.staged_commit && <div className="sub git-revision">{t('release.staged')} · {app.git.staged_commit.slice(0, 8)}</div>}
        {release.observing && <div className="sub git-revision">{t('release.serving')} · {app.git.pending_restart.slice(0, 8)}</div>}
        {release.cleanup && <div className="sub issue">{t('issues.cleanup_pending')}</div>}
        {release.pending && <div className="sub issue">{t('appCard.pendingRestart')}</div>}
        {app.git?.last_status === 'failed' && !deployFailedInline && (
          <div className="sub issue">{app.git.last_error || t('common.error')}</div>
        )}
        {deploy && (
          <div className="sub" style={{ textTransform: 'none', marginTop: 2 }}>
            {warning && <span className="issue">⚠ {warning} </span>}
            {deployFailedInline && <span style={{ color: '#cf1322' }}>{`✖ ${deploy.message || '—'}`}</span>}
            <button
              className="text-link"
              style={{ marginLeft: deployFailedInline ? 8 : 0 }}
              onClick={() => onDialog('deploy')}
            >
              {t(deploying ? 'appCard.deploy.log' : 'appCard.latestDeploy')}
            </button>
          </div>
        )}
      </div>
      <div className="port">
        {app.port ? (
          <>
            <span className="lbl">Port</span>
            {isRunning ? (
              <button
                type="button"
                className="port-chip"
                onClick={openPort}
                title={t('appCard.clickToOpen')}
              >
                {app.port} ↗
              </button>
            ) : (
              <span>{app.port}</span>
            )}
          </>
        ) : (
          <span className="lbl">—</span>
        )}
      </div>
      <div className="metrics">
        {app.lastSampleAt ? (
          <span title={new Date(app.lastSampleAt).toLocaleString()}>
            {t('appCard.lastSample')} {new Date(app.lastSampleAt).toLocaleTimeString()}
          </span>
        ) : isRunning && app.metrics ? (
          <span>{app.metrics.cpu.toFixed(1)}% · {memShort(app.metrics.memory)}</span>
        ) : (
          <span className="lbl">—</span>
        )}
      </div>
      <div className="kind">{app.deploy_type}</div>
      <div
        className={`status ${deploying || isRunning ? 'live' : 'idle'}`}
        title={deploying && !trialPhase ? progressTitle : undefined}
      >
        {deploying
          ? trialPhase ? '● ' + t('release.' + release.phase) : `● ${t('appCard.deploy.live')}${deploy.step ? ` · ${t(`appCard.deploy.step.${deploy.step}`)}` : ''}`
          : t(`appCard.status.${app.status}`)}
      </div>
      <div className="acts">
        {isRunning || uncertain ? (
          <button className="act" onClick={() => onStop(app.id)} disabled={deploying} title={busyTitle}>
            {t('appCard.stop')}
          </button>
        ) : (
          <button
            className="act"
            onClick={() => onStart(app.id)}
            disabled={starting || deploying}
            title={busyTitle}
          >
            {starting ? t('appCard.starting') : t('appCard.start')}
          </button>
        )}
        <button className="act" onClick={() => onDialog('directory')}>
          {t('appCard.viewDirectory')}
        </button>
        <button className="act" onClick={() => navigate(`/apps/${app.id}/logs`)}>
          {t('appCard.logs')}
        </button>
        <button className="act" onClick={() => navigate(`/apps/${app.id}/metrics`)}>
          {t('appCard.metrics')}
        </button>
        {!app.git && (
          <button
            className="act"
            onClick={() => navigate(`/apps/${app.id}/upload`)}
            disabled={deploying}
            title={busyTitle}
          >
            {t('appCard.upload')}
          </button>
        )}
        <details className="more-actions">
          <summary className="act">{t('appCard.more')}</summary>
          <div className="extra-actions">
            <button className="act" onClick={() => onDialog('history')}>
              {t('appCard.history')}
            </button>
            <button className="act" onClick={() => onDialog('backup')}>
              {t('appCard.backup')}
            </button>
            {app.deploy_type === 'npm' && (
              <button
                className="act"
                onClick={() => onDialog('env')}
                disabled={deploying}
                title={busyTitle}
              >
                {t('appCard.env')}
              </button>
            )}
            <button
              className="act"
              onClick={() => onDialog('git')}
              disabled={deploying}
              title={busyTitle}
            >
              {t('appCard.git')}
            </button>
            <button className="act" onClick={() => onDialog('health')} disabled={deploying}>
              {t('appCard.health')}
            </button>
            {appConfig?.proxyEnabled && isRunning && app.port && (
              <span className="default-toggle" title={busyTitle}>
                <Switch
                  size="small"
                  checked={!!app.is_default}
                  disabled={deploying}
                  onChange={(checked) => onToggleDefault(app, checked)}
                />
                <span className="default-toggle__label">{t('appCard.rootDefault')}</span>
              </span>
            )}
            <button
              className="act"
              onClick={() => onDialog('delete')}
              disabled={isRunning || uncertain || deploying}
              title={busyTitle}
            >
              {t('appCard.delete')}
            </button>
          </div>
        </details>
      </div>
    </li>
  )
}

export default AppRow
