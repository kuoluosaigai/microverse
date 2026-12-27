// Inherited by Git, npm and PM2 when managing an app. Keep platform-only
// update credentials out of build scripts and app process environments.
module.exports = function appEnv() {
  const env = { ...process.env };
  delete env.UPDATE_GITHUB_TOKEN;
  delete env.UPDATE_NOTIFY_URL;
  return env;
};
