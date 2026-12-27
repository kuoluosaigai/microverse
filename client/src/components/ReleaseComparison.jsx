import { useTranslation } from 'react-i18next'

const format = (value, unit) => value == null ? '—' : value + '\u00a0' + unit
const time = ms => ms == null ? '—' : format((ms / 1000).toFixed(2), 's')

export default function ReleaseComparison({ rows }) {
  const { t } = useTranslation()
  if (rows.length < 2) return <p>{t('release.compareHint')}</p>
  const stages = new Set(rows.flatMap(row => row.trace?.stages?.map(s => s.name) || []))
  const metrics = [
    [t('release.elapsed'), row => time(row.durationMs)],
    [t('release.memory'), row => format(row.peakMemory == null ? null : Math.ceil(row.peakMemory / 1048576), 'MiB')],
    [t('release.diskDelta'), row => format(row.trace?.diskDropMb, 'MiB')],
    ...Array.from(stages, name => [t(['release.' + name, 'appCard.deploy.step.' + name]), row => {
      const step = row.trace?.stages?.find(s => s.name === name)
      return step?.end ? time(step.end - step.at) : '—'
    }])
  ]
  return <table className="release-compare">
    <thead><tr><th>{t('release.compare')}</th>{rows.map(row =>
      <th key={row.id} title={row.revision}>#{row.id}<br />{row.revision?.slice(0, 8)}</th>)}</tr></thead>
    <tbody>{metrics.map(([label, value]) =>
      <tr key={label}><th scope="row">{label}</th>{rows.map(row => <td key={row.id}>{value(row)}</td>)}</tr>)}</tbody>
  </table>
}
