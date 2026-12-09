import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Node can keep the link spelling in import.meta.url under --preserve-symlinks-main.
export function isMainModule(moduleUrl, entry = process.argv[1]) {
  if (!entry) return false;
  try { return realpathSync(entry) === realpathSync(fileURLToPath(moduleUrl)); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

// On Windows, a host that launches a plugin script with cwd inside the plugin folder
// holds a non-shareable rename lock (EBUSY) on that folder for the process lifetime.
// Move cwd to the drive root once at startup so future atomic plugin swaps succeed.
export function releaseOwnCwd(moduleUrl) {
  if (process.platform !== 'win32') return;
  try {
    const pluginRoot = realpathSync(fileURLToPath(new URL('..', moduleUrl))).toLowerCase();
    const scriptsDir = path.join(pluginRoot, 'scripts');
    const cwd = realpathSync(process.cwd()).toLowerCase();
    if (cwd === pluginRoot || cwd === scriptsDir) {
      process.chdir(path.parse(pluginRoot).root);
    }
  } catch { /* best-effort; never block startup */ }
}
