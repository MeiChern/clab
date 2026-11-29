import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { connectSecret } from '../shared/connect-wire.js';
import { CLAB_CONNECT_ORIGIN, connectTaskUrl } from '../shared/project-task.js';
import { dataDirPath } from './paths.js';

export function projectTaskConnectUrl(id: string) {
  let hostId: string | undefined;
  try {
    const key = readFileSync(join(dataDirPath, 'clab-connect-host.key'), 'utf8').trim();
    if (connectSecret.test(key)) hostId = createHash('sha256').update(key).digest('hex').slice(0, 32);
  } catch { /* A phone can still use its currently paired host. */ }
  return connectTaskUrl(id, CLAB_CONNECT_ORIGIN, hostId);
}
