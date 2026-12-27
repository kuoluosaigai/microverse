const router = require('express').Router();
const { queries } = require('../db');
const AppManager = require('../services/app-manager');
const LogManager = require('../services/log-manager');

// Stream an app's PM2 logs as SSE (recent history + live).
router.get('/apps/:id/logs/stream', async (req, res, next) => {
  // 1. Resolve the app BEFORE writing SSE headers so 404 is clean JSON.
  let app;
  try {
    app = await AppManager.getAppById(req.params.id);
    const source = req.query.source ?? 'active';
    if (!['active', 'gateway', 'blue', 'green'].includes(source) || (source !== 'active' && !app.blue_green)) {
      return res.status(400).json({ success: false, error: { message: 'Invalid log source' } });
    }
    if (source === 'gateway') app = { ...app, blue_green: 0, deploy_type: 'gateway' };
    if (source === 'blue' || source === 'green') {
      const dir = require('../services/blue-green').directories(app)[source];
      if (source === 'green' && (await queries.greenDirectory(app.id))?.path !== dir) {
        return res.status(404).json({ success: false, error: { message: 'Release not created' } });
      }
      app = { ...app, path: dir };
    }
  } catch (error) {
    if (error.message === 'App not found') {
      return res.status(404).json({
        success: false,
        error: { message: error.message },
      });
    }
    return next(error);
  }

  // 2. Parse + clamp requested history size.
  const requested = parseInt(req.query.lines, 10);
  const lines = Number.isFinite(requested) && requested > 0
    ? Math.min(requested, 1000)
    : 100;

  // 3. SSE headers + flush so the client connects immediately.
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();

  // Guarded writer — never throws after the client has gone away.
  const send = (event, data) => {
    if (res.writableEnded) return;
    try {
      res.write(`event: ${event}\n`);
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    } catch (_err) {
      /* client gone — req 'close' will clean up */
    }
  };

  // Register disconnect cleanup IMMEDIATELY (before any await). getLogPaths
  // spawns `pm2 jlist` (~100–500 ms); if the client drops in that window the
  // 'close' event must already have a listener, or the heartbeat/tailers we
  // create afterwards would leak (timer + fs.watch per tailer, forever).
  // tailers/heartbeat are assigned later in the try block; if cleanup runs
  // before they exist it's a no-op. After the getLogPaths await we gate on
  // `cleaned` (return early) so a during-await disconnect never creates the
  // leakable resources in the first place.
  let cleaned = false;
  let tailers = [];
  let heartbeat = null;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (heartbeat) clearInterval(heartbeat);
    tailers.forEach((t) => t.stop());
  };
  req.on('close', cleanup);
  req.on('error', cleanup);

  try {
    const paths = await LogManager.getLogPaths(app);

    // If the client disconnected during the await above, cleanup already ran
    // (cleaned === true). Bail before creating any tailers/heartbeat — Node is
    // single-threaded so 'close' can't fire again until this sync block yields,
    // meaning cleaned cannot flip true here mid-block; any later disconnect
    // runs cleanup normally. Prevents the during-await leak at the source.
    if (cleaned) return;

    // 4. History: out first, then err (PM2 logs aren't timestamped, so exact
    //    chronological merge of past lines isn't possible — live lines stream
    //    in true order with a server send timestamp).
    const history = [
      ...LogManager.readHistory(paths.outPath, 'out', lines),
      ...LogManager.readHistory(paths.errPath, 'err', lines),
    ];
    send('history', { lines: history });

    // 5. Live tail both streams.
    tailers = [
      LogManager.createTailer(paths.outPath, 'out', ({ level, msg }) =>
        send('line', { level, msg, ts: Date.now() })
      ),
      LogManager.createTailer(paths.errPath, 'err', ({ level, msg }) =>
        send('line', { level, msg, ts: Date.now() })
      ),
    ];

    // 6. Keep-alive heartbeat.
    heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(': ping\n\n');
    }, 15000);
  } catch (error) {
    send('error', { message: error.message || 'Failed to stream logs' });
    try { res.end(); } catch (_e) { /* ignore */ }
  }
});

module.exports = router;
