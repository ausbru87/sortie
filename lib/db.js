'use strict';

// Deployment-neutral identity/ACL store loader. The container distribution
// uses SQLite. Downstream deployments can inject an async adapter without
// changing auth, ACL, or HTTP code.

const path = require('path');
const ROOT = path.join(__dirname, '..');

function loadAdapter() {
  const configured = process.env.SORTIE_IDENTITY_STORE;
  if (!configured) return require('./identity-sqlite');
  const modulePath = path.isAbsolute(configured) ? configured : path.resolve(ROOT, configured);
  const adapter = require(modulePath);
  for (const method of ['ensureReady', 'all', 'get', 'run', 'close']) {
    if (!adapter || typeof adapter[method] !== 'function') {
      throw new Error('identity store adapter is missing ' + method + '(): ' + modulePath);
    }
  }
  return adapter;
}

const store = loadAdapter();

module.exports = {
  openDb: (dataDir) => store.ensureReady({ dataDir }),
  getDb: () => store,
  closeDb: () => store.close(),
  BACKEND: store.BACKEND || 'custom',
};
