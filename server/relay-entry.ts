import { readFileSync } from 'node:fs';
import { createClabRelay, relayConfig } from './remote-relay.js';

try {
  const settings = relayConfig(process.env.CLAB_RELAY_ORIGIN ?? '', process.env.CLAB_RELAY_TOKEN ?? '');
  const tls = {
    cert: readFileSync(process.env.CLAB_RELAY_TLS_CERT ?? ''),
    key: readFileSync(process.env.CLAB_RELAY_TLS_KEY ?? ''),
  };
  const port = Number(new URL(settings.origin).port || '443');
  const { server, close } = createClabRelay(settings, tls);
  server.on('error', error => { console.error(`Clab 中继启动失败：${error.message}`); process.exitCode = 1; });
  server.listen(port, () => console.log(`Clab 中继已监听 ${settings.origin}`));
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
} catch (error) {
  console.error(`Clab 中继配置无效：${(error as Error).message}`);
  process.exitCode = 1;
}
