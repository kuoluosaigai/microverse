// Host essentials only. Per-app variables are added separately by resolveEnv.
// Keep registry and Git credentials out of PM2 and runtime processes.
const base = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'TMP', 'TEMP',
  'APPDATA', 'LOCALAPPDATA', 'SYSTEMROOT', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT', 'USERPROFILE',
  'HOMEDRIVE', 'HOMEPATH', 'WINDIR', 'PROGRAMFILES', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'
];
const variables = {
  git: ['SSH_AUTH_SOCK', 'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_ASKPASS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'],
  build: ['CI', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NPM_CONFIG_REGISTRY', 'NPM_CONFIG_CACHE',
    'NPM_CONFIG_OFFLINE', 'NPM_CONFIG_PREFER_OFFLINE', 'NPM_CONFIG_CAFILE', 'NPM_CONFIG_USERCONFIG'],
  runtime: ['PM2_HOME', 'NODE_ENV']
};
module.exports = function appEnv(stage = 'runtime') {
  const keys = new Set([...base, ...variables[stage]]);
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => keys.has(key.toUpperCase())));
};
