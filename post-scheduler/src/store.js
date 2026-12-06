import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

// A small JSON-file store. One process owns it; writes are serialised and
// atomic (write to a temp file, then rename) so a crash never leaves it torn.
const empty = () => ({ accounts: {}, posts: [] });
let db = null;
let file = null;
let writing = Promise.resolve();

export function load() {
  file = path.join(config.dataDir, 'db.json');
  fs.mkdirSync(config.uploadsDir, { recursive: true });
  db = fs.existsSync(file) ? { ...empty(), ...JSON.parse(fs.readFileSync(file, 'utf8')) } : empty();
  return db;
}

export function data() {
  if (!db) load();
  return db;
}

export function save() {
  const snapshot = JSON.stringify(db, null, 2);
  writing = writing.then(async () => {
    const tmp = `${file}.tmp`;
    await fs.promises.writeFile(tmp, snapshot, { mode: 0o600 });
    await fs.promises.rename(tmp, file);
  });
  return writing;
}

export const getAccount = (provider) => data().accounts[provider] || null;

export function setAccount(provider, account) {
  if (account) data().accounts[provider] = account;
  else delete data().accounts[provider];
  return save();
}
