import { DatabaseSync } from 'node:sqlite';
import { accountStore } from '../state.mjs';
import { runCommand } from '../commands.mjs';
import { Repository } from './repository.mjs';

export const owner = 'did:plc:owner';
export const target = 'did:plc:alice';
const policy = { allow: [], rules: [{ name: 'One', subjects: [target] }] };

export function fixture(t) {
  const db = new DatabaseSync(':memory:');
  const close = () => db.close();
  t?.after(close);
  db.exec('PRAGMA foreign_keys=ON');
  const accounts = accountStore(db);
  accounts.importAccount(owner, JSON.stringify({
    accountDid: owner, pds: 'https://test.example', rules: [],
  }));
  const repo = new Repository();
  repo.login = async () => {};
  Object.defineProperty(repo, 'durable', { get: () => accounts.load(owner).state });

  async function command(args, body, options = {}) {
    const rows = [];
    await runCommand(args, {
      accounts, expectedAccount: owner, makePds: () => repo,
      emit: row => rows.push(row), inputText: JSON.stringify(body), ...options,
    });
    return rows[0];
  }
  const run = (...args) => command(args);
  const preview = async (draft = policy) => (await command(['rules', 'preview', '-'], draft)).previewId;
  function makeDue(id) {
    const { state, save } = accounts.load(owner, { includePreviews: true });
    if (state.previews[id]) {
      state.previews[id].retryAt = new Date(0).toISOString();
      save();
    }
  }
  return { accounts, close, repo, command, run, preview, makeDue };
}
