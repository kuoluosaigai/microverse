// task(signal, mode) handles its own errors and can return false to finish.
// Schedule from completion so slow requests never pile up. A user action
// supersedes any older snapshot, even when a background fetch is in flight.
export function startPolling(task, delay, page = document) {
  let timer
  let current
  let stopped = false

  function stop() {
    stopped = true
    clearTimeout(timer)
    current?.abort()
    page.removeEventListener('visibilitychange', onVisibility)
  }

  async function run(mode) {
    if (stopped) return
    clearTimeout(timer)
    current?.abort()
    const request = new AbortController()
    current = request
    try {
      const result = await task(request.signal, mode)
      if (current === request && result === false) stop()
    } finally {
      if (current === request) {
        current = null
        if (!stopped && !page.hidden) timer = setTimeout(tick, typeof delay === 'function' ? delay() : delay)
      }
    }
  }

  function tick() {
    if (!page.hidden && !current) return run('silent')
  }

  function onVisibility() {
    clearTimeout(timer)
    if (!page.hidden) tick()
  }

  page.addEventListener('visibilitychange', onVisibility)
  run('initial')
  return { refresh: () => run('refresh'), stop }
}
