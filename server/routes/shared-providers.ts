import type { Express, Request, Response } from 'express';
import { bindProvider, cleanStaleZcodeProviders, providerSettings, providerSources, removeProvider, saveProvider } from '../shared-providers.js';
import { invalidateAllModelCaches } from '../model-cache.js';
import { registry } from '../agents/registry.js';

export function registerSharedProviderRoutes(app: Express) {
  try { cleanStaleZcodeProviders(); } catch { console.warn('[shared-providers] 无法清理旧的 ZCode 临时配置'); }
  const run = (fn: (req: Request) => unknown) => (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    try { res.json(fn(req)); } catch (e) {
      res.status(400).json({ error: e instanceof Error ? e.message : '共享配置操作失败。' });
    }
  };
  const root = '/api/shared-providers';
  app.get(root, run(() => providerSettings()));
  app.get(root + '/sources/:source', run(req => providerSources(req.params.source)));
  app.post(root, run(req => saveProvider(req.body ?? {})));
  app.put(root + '/bindings/:agent', run(req => {
    bindProvider(req.params.agent, req.body?.providerId, req.body?.model);
    invalidateAllModelCaches('sharedProviderBinding');
    void registry.probeOne(req.params.agent, true).catch(() => {});
    return providerSettings();
  }));
  app.put(root + '/:id', run(req => {
    const provider = saveProvider(req.body ?? {}, req.params.id);
    invalidateAllModelCaches('sharedProviderChanged');
    return provider;
  }));
  app.delete(root + '/:id', run(req => { removeProvider(req.params.id); return providerSettings(); }));
}
