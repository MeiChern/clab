import path from 'node:path';
import { dataDirPath } from './paths.js';
import { readConfigFile, writeConfigFile } from './config-file.js';

interface ImageSettings {
  apiKey?: string;
  model?: string;
  size?: string;
}

const settingsFile = path.join(dataDirPath, 'image-settings.json');

export function readImageSettings(): ImageSettings {
  const value = readConfigFile(settingsFile);
  if (!value || typeof value !== 'object') return {};
  const { apiKey, model, size } = value as Record<string, unknown>;
  return {
    apiKey: typeof apiKey === 'string' ? apiKey.trim() || undefined : undefined,
    model: typeof model === 'string' ? model : undefined,
    size: typeof size === 'string' ? size : undefined,
  };
}

export function updateImageSettings(patch: Partial<{ apiKey: string | null; model: string; size: string }>): void {
  const { apiKey } = patch;
  const next = readImageSettings();
  if (apiKey === null) delete next.apiKey;
  else if (apiKey !== undefined) next.apiKey = apiKey;
  if (patch.model !== undefined) next.model = patch.model;
  if (patch.size !== undefined) next.size = patch.size;
  writeConfigFile(settingsFile, next);
}
