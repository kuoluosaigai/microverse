import { useEffect, useState } from 'react'
import { Modal, Spin, Input, Checkbox, message } from 'antd'
import { FolderFilled, FileOutlined } from '@ant-design/icons'
import { useTranslation } from 'react-i18next'
import { getAppFiles, backupAppUrl, setAppHealth } from '../api/apps'
import EnvModal from './EnvModal'
import GitModal from './GitModal'
import DeployLogDrawer from './DeployLogDrawer'

// The dashboard mounts only the selected dialog, keyed by app and action.
// Keep it mounted during Ant's close animation, then discard its private state.
export default function AppRowDialog({ type, app, onDelete, onRefresh, afterClose }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(true)
  const [files, setFiles] = useState(null)
  const [deleteFiles, setDeleteFiles] = useState(false)
  const [includeEnv, setIncludeEnv] = useState(true)
  const [path, setPath] = useState(app.health_path || '')
  const [codes, setCodes] = useState(app.health_codes || '200')
  const [saving, setSaving] = useState(false)
  const close = () => setOpen(false)

  useEffect(() => {
    if (!open || type !== 'directory') return
    let active = true
    getAppFiles(app.id)
      .then(data => { if (active) setFiles(data) })
      .catch(() => {
        if (!active) return
        message.error(t('appCard.loadDirectoryError'))
        setOpen(false)
      })
    return () => { active = false }
  }, [app.id, open, type, t])

  if (type === 'health') {
    const save = async () => {
      setSaving(true)
      try {
        await setAppHealth(app.id, path.trim(), codes.trim())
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
        <p>{t('appCard.backupScope')}</p>
        <p>{t('appCard.backupWarning')}</p>
        <Checkbox checked={includeEnv} onChange={e => setIncludeEnv(e.target.checked)}>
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
