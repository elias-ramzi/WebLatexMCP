import { RemoteDeviceStore } from '../lib/remoteDevices.js';
import { ensureUiDir } from './uiFiles.js';

export { CODE_TTL_MS, MAX_DEVICES, type Device } from '../lib/remoteDevices.js';

/**
 * The web UI's phones, in `<workspace>/.ui/remote/devices.json` (`0600`). The daemon has a
 * separate store: pairing with the restricted UI remote must never grant daemon access.
 */
export class DeviceStore extends RemoteDeviceStore {
  constructor(workspaceRoot: string, now: () => number = Date.now) {
    super({
      directory: () => ensureUiDir(workspaceRoot, 'remote'),
      now,
      log: (line) => console.error(`[web-latex-mcp ui] ${line}`),
      // Version 1 retains lenient reading of historical/damaged UI files.
      strict: false,
    });
  }
}
