import { findWindowsDesktopExecutable } from './probe.js';
import type { AgentStatus } from './types.js';

/** Windows 桌面程序只作为安装证据，ACP 仍使用独立的 agy。 */
export function detectAntigravityDesktop(): NonNullable<AgentStatus['desktopInstallations']> {
  const installations = [];
  for (const [name, folder, executable, shortcut] of [
    ['Antigravity 桌面版', 'antigravity', 'Antigravity.exe', 'Antigravity.lnk'],
    ['Antigravity IDE', 'Antigravity IDE', 'Antigravity IDE.exe', 'Antigravity IDE.lnk'],
  ]) {
    const detectedPath = findWindowsDesktopExecutable(folder, executable, shortcut);
    if (detectedPath) installations.push({ name, path: detectedPath });
  }
  return installations;
}
