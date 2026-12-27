const express = require('express');
const fs = require('fs');
const AppManager = require('../services/app-manager');
const DeployJobs = require('../services/deploy-jobs');
const BackupManager = require('../services/backup-manager');
const { restoreUpload } = require('../middleware/upload');
const { sendDeployConflict } = require('./deploy-conflict');
const config = require('../config');
const { queries } = require('../db');

const router = express.Router();

router.put('/apps/:id/health', async (req, res, next) => {
  try {
    const app = await AppManager.getAppById(req.params.id);
    await DeployJobs.assertIdle(app.id, '修改健康检查');
    let health;
    try {
      health = require('../services/readiness').validateHealth(req.body?.path, req.body?.codes);
      if (typeof req.body?.path !== 'string') throw new Error('A path is required. Send an empty string to disable HTTP checks.');
      if (health.path && !config.deployment.readyTimeoutMs) throw new Error('APP_READY_TIMEOUT_MS is disabled');
    } catch (error) {
      return res.status(400).json({ success: false, error: { message: error.message } });
    }
    const rollback = req.body.autoRollback;
    if (rollback !== undefined && typeof rollback !== 'boolean') {
      return res.status(400).json({ success: false, error: { message: 'Invalid autoRollback' } });
    }
    const enabled = req.body.blueGreen === undefined ? !!app.blue_green : req.body.blueGreen;
    if (typeof enabled !== 'boolean' || (enabled && (!app.git || !health.path ||
        health.codes.split(',').some(code => !code.startsWith('2'))))) {
      return res.status(400).json({ success: false, error: { message: 'Blue/green requires Git and a 2xx HTTP readiness check' } });
    }
    const result = await queries.setHealth(app.id, health.path, health.codes, rollback, Number(enabled));
    if (!result.changes) return res.status(409).json({ success: false, error: { message: 'Stop the app before changing deployment strategy' } });
    res.json({ success: true, data: { ...health, blueGreen: enabled } });
  } catch (error) {
    if (sendDeployConflict(res, error)) return;
    if (error.message === 'App not found') return res.status(404).json({ success: false, error: { message: error.message } });
    next(error);
  }
});

router.get('/apps/:id/history', async (req, res, next) => {
  try {
    if (!await queries.getAppById(req.params.id)) return res.sendStatus(404);
    res.json({ success: true, data: await queries.getDeploymentHistory(req.params.id) });
  } catch (error) {
    next(error);
  }
});

router.get('/apps/:id/backup-status', async (req, res, next) => {
  try {
    if (!await queries.getAppById(req.params.id)) return res.sendStatus(404);
    const { backupDir, backupHours, backupKeep } = require('../config').deployment;
    res.json({ success: true, data: {
      enabled: !!backupDir, intervalHours: backupHours, keep: backupKeep,
      ...await queries.getBackupStatus(req.params.id)
    } });
  } catch (error) {
    next(error);
  }
});

async function backupSource(req, res, next) {
  try {
    const app = await queries.getBackupGuard(req.params.id);
    if (!app) return res.sendStatus(404);
    if (app.busy || app.pending_restart) {
      return res.status(409).json({ success: false, error: { message: 'Wait for a confirmed release before exporting' } });
    }
    res.locals.backupSource = app;
    next();
  } catch (error) { next(error); }
}

router.get('/apps/:id/backup-size', backupSource, async (req, res, next) => {
  try {
    const app = res.locals.backupSource;
    const data = await BackupManager.measure(app, { includeEnv: req.query.includeEnv !== 'false' });
    res.json({ success: true, data });
  } catch (error) {
    if (error.message === 'App not found') return res.sendStatus(404);
    next(error);
  }
});

// Download a backup zip of an app (files + manifest)
router.get('/apps/:id/backup', backupSource, async (req, res, next) => {
  try {
    const app = res.locals.backupSource;
    const { stream, filename } = await BackupManager.createBackup(app, {
      includeEnv: req.query.includeEnv !== 'false'
    });
    res.set({
      'Content-Type': 'application/zip',
      'Content-Disposition': `attachment; filename="${filename}"`
    });
    await require('node:stream/promises').pipeline(stream, res);
  } catch (error) {
    if (error.message === 'App not found') {
      return res.status(404).json({ success: false, error: { message: error.message } });
    }
    next(error);
  }
});

// Restore an app from a backup zip (multipart field 'file')
router.post('/apps/restore', (req, res, next) => {
  restoreUpload(req, res, async (err) => {
    if (err) {
      return res.status(400).json({ success: false, error: { message: err.message } });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, error: { message: 'No backup file provided' } });
    }
    try {
      const preview = req.query.preview === 'true';
      const data = await BackupManager.restoreBackup(req.file.path, {
        preview, originalName: req.file.originalname, expected: req.body.sha256
      });
      res.status(preview ? 200 : 201).json({ success: true, data });
    } catch (error) {
      const isClientError = ['Invalid backup file', 'Invalid app name', 'Invalid deploy_type', 'already exists', 'Unsafe zip entry path']
        .some(s => error.message.includes(s));
      if (isClientError) {
        return res.status(400).json({ success: false, error: { message: error.message } });
      }
      next(error);
    } finally {
      await fs.promises.rm(req.restoreTemp, { recursive: true, force: true })
        .catch(error => console.warn('Cannot remove restore temp directory:', error.message));
    }
  });
});

module.exports = router;
