// Optional saved passwords, one per account, in the operating system's own
// encrypted credential store: Keychain on macOS, Credential Manager on
// Windows, Secret Service (GNOME Keyring, KWallet, …) on Linux. Never written
// to a file here, logged, or returned by any MCP tool.
const SERVICE = 'minerva-mcp';

// Loaded only when needed, so a platform without it can still do everything
// else. On Linux the library would otherwise fall back to a kernel keyring
// that is lost on reboot.
let openEntry = async (account) => {
  const { AsyncEntry } = await import('@napi-rs/keyring');
  return new AsyncEntry(SERVICE, account, { linux: { store: 'secret-service' } });
};

/** Tests only: replace the credential store. */
export function setStoreForTests(fn) {
  openEntry = fn;
}

export async function savePassword(account, password) {
  try {
    await (await openEntry(account)).setPassword(password);
  } catch (e) {
    const hint = process.platform === 'linux' ? ' Linux needs a running Secret Service, such as GNOME Keyring or KWallet.' : '';
    throw new Error(`Could not save to this system's credential store: ${e.message}.${hint}`);
  }
}

/** The saved password, or null when there is none or the store can't be read. */
export async function savedPassword(account) {
  if (!account) return null;
  try {
    return (await (await openEntry(account)).getPassword()) ?? null;
  } catch {
    return null;
  }
}

/** Resolves to whether there was one to delete. */
export async function forgetPassword(account) {
  return (await openEntry(account)).deletePassword();
}
