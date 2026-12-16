// Cross-platform helpers for detecting mounted external/network volumes
// so stalled drives can be isolated per mount point instead of blocking the host.

export function externalVolumeOf(p) {
  const s = String(p || '');
  if (process.platform === 'darwin') {
    const m = /^\/Volumes\/([^/]+)/.exec(s);
    return m ? m[1] : '';
  }
  if (process.platform === 'linux') {
    const m = /^\/(?:mnt|media|run\/media\/[^/]+)\/([^/]+)/.exec(s);
    return m ? m[1] : '';
  }
  if (process.platform === 'win32') {
    const unc = /^\\\\([^\\]+)\\([^\\]+)/.exec(s);
    if (unc) return `${unc[1]}/${unc[2]}`;
    const drv = /^([A-Za-z]):[\\/]/.exec(s);
    if (drv && drv[1].toUpperCase() !== 'C') return `${drv[1].toUpperCase()}:`;
  }
  return '';
}

export const isMac = () => process.platform === 'darwin';
export const isWin = () => process.platform === 'win32';
export const isLinux = () => process.platform === 'linux';
