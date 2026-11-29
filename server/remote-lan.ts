import { X509Certificate } from 'node:crypto';
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { networkInterfaces } from 'node:os';
import { BlockList, isIPv4 } from 'node:net';
import { dirname } from 'node:path';
import { generate } from 'selfsigned';
import type { RemoteLanInterface } from '../shared/remote-chat.js';

export function isLanAddress(address: string): boolean {
  if (!isIPv4(address)) return false;
  const [first, second] = address.split('.').map(Number);
  return first > 0 && first < 224 && first !== 127 &&
    !(first === 169 && second === 254) && !(first === 198 && (second === 18 || second === 19)) &&
    !(first === 100 && second >= 64 && second <= 127);
}

export function lanInterfaces(): RemoteLanInterface[] {
  const found: RemoteLanInterface[] = [];
  for (const [name, interfaces] of Object.entries(networkInterfaces())) {
    for (const entry of interfaces ?? []) {
      if (entry.internal || entry.family !== 'IPv4' || !entry.cidr || !isLanAddress(entry.address)) continue;
      const prefix = Number(entry.cidr.split('/')[1]);
      if (prefix > 0 && prefix <= 32) found.push({ name, address: entry.address, prefix });
    }
  }
  const virtual = /virtual|vethernet|wsl|docker|vmware|hyper-v|虚拟/i;
  return found.sort((left, right) => Number(virtual.test(left.name)) - Number(virtual.test(right.name)));
}

export function lanNetwork(network: RemoteLanInterface): BlockList {
  const allowed = new BlockList();
  allowed.addSubnet(network.address, network.prefix);
  return allowed;
}

export async function lanCertificate(configPath: string, address: string) {
  const file = `${configPath}.lan-${address}.json`;
  try {
    const data = JSON.parse(await readFile(file, 'utf8')) as { key: string; cert: string };
    const x509 = new X509Certificate(data.cert);
    if (x509.checkIP(address) && Date.parse(x509.validTo) > Date.now() + 86_400_000) {
      return { ...data, fingerprint: x509.fingerprint256 };
    }
  } catch { /* The host can regenerate its per-address certificate. */ }

  const now = Date.now();
  const pems = await generate([{ name: 'commonName', value: address }], {
    keyType: 'ec', curve: 'P-256', algorithm: 'sha256',
    notBeforeDate: new Date(now - 300_000), notAfterDate: new Date(now + 365 * 86_400_000),
    extensions: [
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [{ type: 7, ip: address }] },
    ],
  });
  const data = { key: pems.private, cert: pems.cert };
  await mkdir(dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 });
  await rename(`${file}.tmp`, file);
  return { ...data, fingerprint: new X509Certificate(data.cert).fingerprint256 };
}
