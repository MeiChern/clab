import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateVAPIDKeys, sendNotification, type PushSubscription } from 'web-push';

export type { PushSubscription };

export function readPushSubscription(input: unknown): PushSubscription | undefined {
  if (!input || typeof input !== 'object') return;
  const candidate = input as PushSubscription;
  if (typeof candidate.endpoint !== 'string' || candidate.endpoint.length > 2048) return;
  let url: URL;
  try { url = new URL(candidate.endpoint); } catch { return; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return;
  const host = url.hostname;
  if (host !== 'fcm.googleapis.com' && host !== 'updates.push.services.mozilla.com' &&
      !host.endsWith('.push.apple.com') && !host.endsWith('.notify.windows.com')) return;
  const { auth, p256dh } = candidate.keys ?? {};
  if (typeof auth !== 'string' || typeof p256dh !== 'string' ||
      !/^[\w-]{22}$/.test(auth) || !/^[\w-]{87}$/.test(p256dh) ||
      Buffer.from(p256dh, 'base64url')[0] !== 4) return;
  return { endpoint: url.href, keys: { auth, p256dh } };
}

export function createConnectPush(directory: string, origin: string) {
  let keys: ReturnType<typeof generateVAPIDKeys> | undefined;
  const path = join(directory, 'clab-connect-vapid.json');
  function getKeys() {
    if (keys) return keys;
    try { keys = JSON.parse(readFileSync(path, 'utf8')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const created = generateVAPIDKeys();
      writeFileSync(path, JSON.stringify(created), { flag: 'wx', mode: 0o600 });
      keys = created;
    }
    if (!keys?.publicKey || !keys?.privateKey) throw new Error('手机通知密钥无法读取。');
    return keys;
  }
  return {
    publicKey: () => getKeys().publicKey,
    async send(subscription: PushSubscription, hostId: string) {
      const { publicKey, privateKey } = getKeys();
      await sendNotification(subscription, JSON.stringify({ hostId }), {
        TTL: 120, timeout: 5000, topic: 'clab-attention',
        vapidDetails: { subject: origin, publicKey, privateKey },
      });
    },
  };
}
