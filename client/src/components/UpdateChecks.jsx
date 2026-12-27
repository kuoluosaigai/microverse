import { useTranslation } from 'react-i18next'

const date = ms => ms ? new Date(ms).toLocaleString() : '—'

export default function UpdateChecks({ checks, platform = false }) {
  const { t } = useTranslation()
  if (!checks) return null
  const polling = platform ? checks.enabled : checks.polling
  const last = checks.checkedAt ?? checks.checked_at
  return (
    <div className="update-checks" aria-live="polite">
      <strong>{t(platform ? 'automation.platform' : 'automation.polling')}</strong>
      {' · '}{polling ? t('automation.every', { minutes: checks.interval }) : t('automation.off')}
      {checks.window && <div>{t('automation.window', { time: checks.window })}</div>}
      {(polling || !platform) && (
        <div>GitHub Actions · {checks.requireCI ? checks.workflow : t('automation.off')}</div>
      )}
      {checks.outcome && (
        <div>{t('automation.' + checks.outcome)}{last && ' · ' + date(last)}</div>
      )}
      {platform && polling && checks.paused && <div>{t('automation.resume')}</div>}
      {platform && polling && (
        <div>{t(checks.notifications ? 'automation.notify' : 'automation.local')}</div>
      )}
      {!platform && (
        <>
          <div>{t('automation.delivery')} · {t('automation.' + (checks.webhook_result || 'none'))}
            {checks.webhook_at && ' · ' + date(checks.webhook_at)}</div>
          <div>{t('automation.verified')} · {date(checks.verified_at)}</div>
          <div>{t('automation.help')}</div>
        </>
      )}
    </div>
  )
}
