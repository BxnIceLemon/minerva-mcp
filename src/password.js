// Saved sign-ins (username and password), one per account, in the operating
// system's own encrypted credential store: Keychain on macOS, Credential
// Manager on Windows, Secret Service (GNOME Keyring, KWallet, …) on Linux.
// Never written to a file here, logged, or returned by any MCP tool.
const SERVICE = 'minerva-mcp';

// Loaded only when needed, so a platform without it can still do everything
// else. On Linux the library would otherwise fall back to a kernel keyring
// that is lost on reboot.
let openEntry = async (key) => {
  const { AsyncEntry } = await import('@napi-rs/keyring');
  return new AsyncEntry(SERVICE, key, { linux: { store: 'secret-service' } });
};

/** Tests only: replace the credential store. */
export function setStoreForTests(fn) {
  openEntry = fn;
}

export async function saveCredentials(key, { username, password }) {
  try {
    await (await openEntry(key)).setPassword(JSON.stringify({ username, password }));
  } catch (e) {
    const hint = process.platform === 'linux' ? ' Linux needs a running Secret Service, such as GNOME Keyring or KWallet.' : '';
    throw new Error(`Could not save to this system's credential store: ${e.message}.${hint}`);
  }
}

/** The saved { username, password }, or null when there is none or the store can't be read. */
export async function savedCredentials(key) {
  if (!key) return null;
  let value;
  try {
    value = await (await openEntry(key)).getPassword();
  } catch {
    return null;
  }
  if (!value) return null;
  try {
    const c = JSON.parse(value);
    if (c?.username && c?.password) return { username: c.username, password: c.password };
  } catch {
    // Not JSON: a password on its own, saved under the account's username.
  }
  return { username: key, password: value };
}

/** Resolves to whether there was one to delete. */
export async function forgetCredentials(key) {
  return (await openEntry(key)).deletePassword();
}
