import { lazy, Suspense, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { getSystemVersion } from '../api/system'

const UpdateModal = lazy(() => import('./UpdateModal'))

// Each version probe can spawn both Git and PM2. Share in-flight requests
// and recent successes across route changes within the same login only.
const versions = new WeakMap()
const VERSION_TTL_MS = 30000

function readVersion(user) {
  const cached = versions.get(user)
  if (cached && Date.now() < cached.expires) return cached.promise
  const promise = getSystemVersion().catch(error => {
    if (versions.get(user)?.promise === promise) versions.delete(user)
    throw error
  })
  versions.set(user, { promise, expires: Date.now() + VERSION_TTL_MS })
  return promise
}

/**
 * Nav badge showing the running platform version. Renders nothing when the
 * version probe fails (or returns nothing) so a non-git or offline deployment
 * simply has no badge instead of an error.
 */
function UpdateBadge({ user }) {
  const { t } = useTranslation()
  const [version, setVersion] = useState(null)
  const [modalOpen, setModalOpen] = useState(false)

  const [revision, setRevision] = useState(0)

  useEffect(() => {
    let active = true
    readVersion(user)
      .then(data => { if (active) setVersion(data || null) })
      .catch(() => { if (active) setVersion(null) })
    return () => { active = false }
  }, [user, revision])

  if (!version) return null

  const closeModal = (refresh) => {
    setModalOpen(false)
    if (refresh) {
      versions.delete(user)
      setRevision(n => n + 1)
    }
  }

  return (
    <>
      <button type="button" className="nav-link" onClick={() => {
        setModalOpen(true)
        setRevision(n => n + 1)
      }}>
        {(version.updateAvailable || version.incomplete || (version.automation?.enabled && version.automation?.paused)) && (
          <>
            <span aria-hidden>●</span> {t(version.automation?.enabled && version.automation?.paused ? 'automation.paused' : 'update.available')}{' · '}
          </>
        )}
        {version.current
          ? `v${version.current.version} · ${version.current.shortSha}`
          : t('update.noVersion')}
      </button>
      {modalOpen && (
        <Suspense fallback={<span role="status">{t('common.loading')}</span>}>
          <UpdateModal version={version} onClose={closeModal} />
        </Suspense>
      )}
    </>
  )
}

export default UpdateBadge
