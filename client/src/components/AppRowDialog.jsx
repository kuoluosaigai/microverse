import { useEffect, useState } from 'react'
import { Modal, Spin, Input, Checkbox, message } from 'antd'
import { FolderFilled, FileOutlined } from '@ant-design/icons'
import { useTranslation } from 'react-i18next'
import { getAppFiles, backupAppUrl, setAppHealth, measureBackup, getBackupStatus, getDeploymentHistory } from '../api/apps'
import ReleaseComparison from './ReleaseComparison'
import { ReleaseNumbers, ReleaseTimeline } from './ReleaseStatus'
import EnvModal from './EnvModal'
import GitModal from './GitModal'
import DeployLogDrawer from './DeployLogDrawer'

// The dashboard mounts only the selected dialog, keyed by app and action.
// Keep it mounted during Ant's close animation, then discard its private state.
export default function AppRowDialog({ type, app, onDelete, onRefresh, afterClose }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(true)
  const [compare, setCompare] = useState([])
  const [files, setFiles] = useState(null)
  const [deleteFiles, setDeleteFiles] = useState(false)
  const [schedule, setSchedule] = useState(null)
  const [estimate, setEstimate] = useState(null)
  const [measuring, setMeasuring] = useState(false)
  const [includeEnv, setIncludeEnv] = useState(true)
  const [path, setPath] = useState(app.health_path || '')
  const [codes, setCodes] = useState(app.health_codes || '200')
  const [blueGreen, setBlueGreen] = useState(!!app.blue_green)
  const [autoRollback, setAutoRollback] = useState(!!app.auto_rollback)
  const [saving, setSaving] = useState(false)
  useEffect(() => {
    if (type !== 'backup' || !open) return
    let active = true
    getBackupStatus(app.id)
      .then(data => { if (active) setSchedule(data) })
      .catch(() => { if (active) setSchedule({ unavailable: true }) })
    return () => { active = false }
  }, [app.id, open, type])

  const close = () => setOpen(false)
  const measure = async () => {
    setMeasuring(true)
    try {
      setEstimate(await measureBackup(app.id, includeEnv))
    } catch {
      message.error(t('appCard.measureError'))
    } finally {
      setMeasuring(false)
    }
  }

  useEffect(() => {
    if (!open || !['directory', 'history'].includes(type)) return
    let active = true
    const load = type === 'history' ? getDeploymentHistory : getAppFiles
    load(app.id)
      .then(data => { if (active) setFiles(data) })
      .catch(() => {
        if (!active) return
        message.error(t(type === 'history' ? 'appCard.historyError' : 'appCard.loadDirectoryError'))
        setOpen(false)
      })
    return () => { active = false }
  }, [app.id, open, type, t])

  if (type === 'history') {
    return (
      <Modal title={t('appCard.history') + ' · ' + app.name} open={open} afterClose={afterClose}
        footer={null} onCancel={close}>
        {!files ? <Spin /> : !files.length ? <p>{t('appCard.noHistory')}</p> : (
          <>
          {files.length > 1 && <ReleaseComparison rows={compare} />}
          <ol className="release-list">
            {files.map(item => (
              <li key={item.id}>
                {files.length > 1 && <Checkbox aria-label={t('release.compare') + ' ' + item.id}
                  checked={compare.includes(item)} disabled={compare.length === 2 && !compare.includes(item)}
                  onChange={e => setCompare(e.target.checked ? [...compare, item] : compare.filter(x => x !== item))} />}
                {' '}{new Date(item.finished_at.replace(' ', 'T') + 'Z').toLocaleString()}
                {' · '}{item.kind === 'git' ? 'Git' : t('common.start')}
                {item.revision && <code title={item.revision}> {item.revision.slice(0, 8)}</code>}
                {' · '}{t(item.status === 'staged' ? 'release.staged' : item.status === 'succeeded' ? 'common.success' : 'common.error')}
                {item.releaseId && <code title={item.releaseId}> · #{item.releaseId.slice(0, 8)}</code>}
                {item.phase && !['failed', 'staged'].includes(item.phase) && <span> · {t('release.' + item.phase)}</span>}
                <ReleaseNumbers item={item} />
                {item.trace && <ReleaseTimeline trace={item.trace}
                  now={Date.parse(item.finished_at.replace(' ', 'T') + 'Z')} />}
                {item.message && <div>{item.message}</div>}
              </li>
            ))}
          </ol>
          </>
        )}
      </Modal>
    )
  }

  if (type === 'health') {
    const save = async () => {
      setSaving(true)
      try {
        await setAppHealth(app.id, path.trim(), codes.trim(), autoRollback, app.git ? blueGreen : undefined)
        close()
        onRefresh()
      } catch (err) {
        message.error(err.response?.data?.error?.message || t('appCard.healthError'))
      } finally {
        setSaving(false)
      }
    }
    return (
      <Modal title={t('appCard.health')} open={open} afterClose={afterClose}
        onOk={save} confirmLoading={saving} onCancel={close}>
        <p>{t('appCard.healthHelp')}</p>
        {app.git && <div className="update-checks">
          <Checkbox checked={blueGreen} disabled={app.status !== 'stopped'} onChange={e => setBlueGreen(e.target.checked)}>
            {t('appCard.blueGreen')}
          </Checkbox>
          <div>{t('appCard.blueHelp')}</div>
        </div>}
        {app.git && !blueGreen && <Checkbox checked={autoRollback} onChange={e => setAutoRollback(e.target.checked)}>
          {t('appCard.autoRollback')}
        </Checkbox>}
        <label>{t('appCard.healthPath')}
          <Input value={path} placeholder="/health" onChange={e => setPath(e.target.value)} allowClear />
        </label>
        <label>{t('appCard.healthCodes')}
          <Input value={codes} disabled={!path.trim()} onChange={e => setCodes(e.target.value)} />
        </label>
      </Modal>
    )
  }

  if (type === 'env') {
    return <EnvModal appId={app.id} open={open} onCancel={close} afterClose={afterClose} />
  }
  if (type === 'git') {
    return <GitModal app={app} open={open} onClose={close} onChanged={onRefresh} afterClose={afterClose} />
  }
  if (type === 'deploy') {
    return (
      <DeployLogDrawer
        appId={app.id}
        appName={app.name}
        open={open}
        onClose={close}
        afterClose={afterClose}
      />
    )
  }

  if (type === 'directory') {
    return (
      <Modal
        title={t('appCard.directoryTitle')}
        open={open}
        afterClose={afterClose}
        onCancel={close}
        footer={null}
        width={560}
      >
        {files === null ? (
          <div style={{ textAlign: 'center', padding: '40px 0' }}>
            <Spin />
          </div>
        ) : files.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '40px 0' }}>
            <div className="loading-line">{t('appCard.directoryEmpty')}</div>
          </div>
        ) : (
          <ul className="file-list">
            {files.map((f, i) => (
              <li className="file-row" key={`${f.type}-${f.name}`}>
                <div className="num">{String(i + 1).padStart(2, '0')}</div>
                <div className="ext">
                  {f.type === 'directory' ? 'DIR' : (f.name.split('.').pop() || 'FILE').toUpperCase()}
                </div>
                <div className="fname">
                  {f.type === 'directory' ? (
                    <FolderFilled style={{ color: 'var(--ink-3)', marginRight: 8 }} />
                  ) : (
                    <FileOutlined style={{ color: 'var(--ink-3)', marginRight: 8 }} />
                  )}
                  {f.name}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Modal>
    )
  }

  if (type === 'backup') {
    return (
      <Modal title={t('appCard.backup') + ' · ' + app.name} open={open} afterClose={afterClose}
        onCancel={close} cancelText={t('common.cancel')} okText={t('appCard.download')}
        onOk={() => {
          const a = document.createElement('a')
          a.href = backupAppUrl(app.id, includeEnv)
          a.download = app.name + '-backup.zip'
          document.body.appendChild(a)
          a.click()
          a.remove()
          close()
        }}
      >
        {schedule && <div className="update-checks" role="status">
          <strong>{t('scheduled.title')}</strong>
          {' · '}{schedule.unavailable ? t('scheduled.unavailable') : schedule.enabled
            ? t('scheduled.every', { hours: schedule.intervalHours, keep: schedule.keep }) : t('automation.off')}
          {schedule.enabled && (
            <div>{t('scheduled.' + (schedule.damaged ? 'integrity' : schedule.outcome || 'waiting'))}
              {schedule.attemptedAt && ' · ' + new Date(schedule.attemptedAt).toLocaleString()}
            </div>
          )}
          {schedule.checkedAt && !schedule.damaged && <div>{t('scheduled.verified')} · {new Date(schedule.checkedAt).toLocaleString()}</div>}
          {schedule.repairedAt && <div>{t('scheduled.repaired')} · {new Date(schedule.repairedAt).toLocaleString()}</div>}
          {schedule.revision && !schedule.damaged && <div>{t('release.archive')} · <code>{schedule.revision.slice(0, 8)}</code></div>}
          {schedule.lastSuccess && <div>{t('scheduled.last', {
            when: new Date(schedule.lastSuccess).toLocaleString(), size: schedule.bytes.toLocaleString()
          })}</div>}
        </div>}
        <p>{t('appCard.backupScope')}</p>
        <p>{t('appCard.backupWarning')}</p>
        <button type="button" className="text-link" disabled={measuring} onClick={measure}>
          {measuring ? t('common.loading') : t('appCard.measure')}
        </button>
        {estimate && <p role="status">
          {t('appCard.sizeResult', { zip: estimate.compressed.toLocaleString(), raw: estimate.extracted.toLocaleString() })}
          <br />{t('appCard.requiredLimits', { zip: estimate.compressed + 1, raw: estimate.extracted })}
          <br />{t(estimate.fits ? 'appCard.sizeFits' : 'appCard.sizeExceeded')}
        </p>}
        <p />
        <Checkbox checked={includeEnv} disabled={measuring} onChange={e => { setIncludeEnv(e.target.checked); setEstimate(null) }}>
          {t('appCard.includeEnv')}
        </Checkbox>
      </Modal>
    )
  }

  if (type === 'delete') {
    return (
      <Modal
        title={t('appCard.deleteTitle')}
        open={open}
        afterClose={afterClose}
        onOk={() => {
          close()
          onDelete(app.id, deleteFiles)
        }}
        onCancel={close}
        okText={t('common.yes')}
        cancelText={t('common.no')}
        okButtonProps={{ danger: true, disabled: app.status === 'running' || app.deploy?.live }}
      >
        <p>{t('appCard.deleteConfirm')}</p>
        <Checkbox
          checked={deleteFiles}
          onChange={(e) => setDeleteFiles(e.target.checked)}
        >
          {t('appCard.deleteFilesLabel')}
        </Checkbox>
        {deleteFiles && (
          <p style={{ marginTop: 12, marginBottom: 0, color: 'var(--accent)' }}>
            {t('appCard.deleteFilesWarning')}
          </p>
        )}
      </Modal>
    )
  }

  return null
}
