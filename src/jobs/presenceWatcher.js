const cron = require('node-cron');
const { sweepPresence } = require('../services/presenceService');

const startPresenceWatcher = () => {
  cron.schedule('* * * * *', () => {
    sweepPresence()
      .then(({ signedOut, claimed }) => {
        if (signedOut || claimed) console.log(`presenceWatcher: signed out ${signedOut}, assigned ${claimed} waiting lead(s)`);
      })
      .catch((err) => console.error('presenceWatcher run failed:', err));
  });
  console.log('Presence watcher started (checks every minute)');
};

module.exports = { startPresenceWatcher };
