// The pending SHA is also used to pin a live blue/green trial. Only
// unresolved activation after the sync should prompt a restart.
export function releaseState(app) {
  const git = app.git
  const active = !!app.blue_green && git?.last_status === 'updating' && !!git.pending_restart
  const phase = active ? 'observing' : app.blue_green ? git?.releasePhase : null
  return {
    observing: active,
    phase,
    pending: !!git?.pending_restart && git.last_status !== 'updating',
    cleanup: !!git?.cleanupAttempts,
  }
}
