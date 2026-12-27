const express = require('express');
const config = require('../config');

/**
 * Public system endpoints: health check + client bootstrap config.
 * Mounted BEFORE requireAuth in routes/index.js.
 */
const router = express.Router();

// Health check endpoint
router.get('/health', (req, res) => {
  res.json({
    success: true,
    data: {
      status: 'ok',
      timestamp: new Date().toISOString(),
      uptime: process.uptime()
    }
  });
});

// Keep /health cheap and backwards compatible. Only a worker that completed
// boot and can still read the admin table may acknowledge an update.
router.get('/ready', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { bootReady, bootRevision } = req.app.locals;
  const expected = req.get('X-Microverse-Revision');
  if (!bootReady || (expected && expected !== bootRevision)) return res.status(503).end();
  try {
    const { count } = await require('../db').queries.getUserCount();
    return res.status(count > 0 ? 204 : 503).end();
  } catch {
    return res.status(503).end();
  }
});

// Public client configuration (upload limits, etc.)
router.get('/config', (req, res) => {
  res.json({
    success: true,
    data: {
      upload: {
        maxFileSize: config.deployment.maxFileSize,
        restoreLimit: config.deployment.restoreLimit,
        extractLimit: config.deployment.extractLimit,
        maxFiles: config.deployment.maxFiles
      },
      appPublicUrlTemplate: config.deployment.appPublicUrlTemplate || null,
      proxyEnabled: !!config.deployment.proxyEnabled,
      proxyBaseDomain: config.deployment.proxyBaseDomain || null
    }
  });
});

module.exports = router;
