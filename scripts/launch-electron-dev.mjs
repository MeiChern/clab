import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(import.meta.url);
const project = dirname(dirname(script));
const dataDir = resolve(project, process.env.CLAB_DATA_DIR || 'data');

if (process.argv[2] === '--background') {
  const require = createRequire(import.meta.url);
  const { recordStartup, startupErrorFields } = require('../dist-electron/startup-log.cjs');
  let vite;
  let stage = 'vite';
  try {
    const env = { ...process.env, CLAB_DATA_DIR: dataDir };
    delete env.ELECTRON_RUN_AS_NODE;
    if (!env.CLAB_EXISTING_SERVER_URL && !env.CLAB_DEV_SERVER_URL) {
      const { createServer } = await import('vite');
      vite = await createServer({ root: project });
      await vite.listen();
      const address = vite.httpServer?.address();
      if (!address || typeof address === 'string') throw new Error('Vite failed to bind a preview port');
      env.CLAB_DEV_SERVER_URL = `http://127.0.0.1:${address.port}`;
      recordStartup('dev_preview_vite_ready', { port: address.port });
    }

    stage = 'electron';
    const child = spawn(require('electron'), ['.', '--dev'], {
      cwd: project,
      env,
      stdio: 'ignore',
    });
    const [exitCode, signal] = await once(child, 'exit');
    recordStartup('dev_preview_exit', { childPid: child.pid, exitCode, signal });
    process.exitCode = exitCode ?? 1;
  } catch (error) {
    recordStartup('dev_preview_launch_failed', { stage, ...startupErrorFields(error) });
    process.exitCode = 1;
  } finally {
    await vite?.close();
  }
} else {
  // Give the preview its own session and no handles into the launching terminal.
  const worker = spawn(process.execPath, [script, '--background'], {
    cwd: project,
    env: { ...process.env, CLAB_DATA_DIR: dataDir },
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  await once(worker, 'spawn');
  worker.unref();
  console.log(`Clab 开发预览正在后台启动。启动日志 ${join(dataDir, 'logs', 'startup.log')}`);
}
