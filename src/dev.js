// Local development entry: `node src/dev.js` (or `npx nodemon src/dev.js`).
// Uses only .env.dev, never .env, and runs no scheduled jobs.
const path = require('path');
const dotenv = require('dotenv');

const root = path.join(__dirname, '..');
const read = (file) => {
  try { return dotenv.parse(require('fs').readFileSync(path.join(root, file))); } catch { return {}; }
};
const hostOf = (uri) => (String(uri || '').match(/^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)/) || [])[1];
const dbOf = (uri) => (String(uri || '').match(/^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?[^/?]+\/([^?]+)/) || [])[1];

dotenv.config({ path: path.join(root, '.env.dev') });
const uri = process.env.MONGODB_URI;
if (!/dev/i.test(dbOf(uri) || '') || hostOf(uri) === hostOf(read('.env').MONGODB_URI)) {
  console.error('Set MONGODB_URI in .env.dev to the dev cluster, with a database name containing "dev".');
  process.exit(1);
}

// Later dotenv calls in the app must not pull live keys in from .env.
dotenv.config = () => ({ parsed: {} });
require('node-cron').schedule = () => ({ start() {}, stop() {} });

console.log(`DEV mode · database "${dbOf(uri)}" · scheduled jobs off`);
require('./server');
