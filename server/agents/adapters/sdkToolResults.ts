import path from 'node:path';
import type { ArtifactBlock, Block } from '../../../shared/blocks.js';
import { chatImageFile, localImageReferences } from '../../../shared/markdown-image.js';
import { imageMimeOf } from '../../fs.js';

type SdkGeneratedImage = ArtifactBlock & { uri: string };

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

export function sdkToolResults(message: unknown): Record<string, unknown>[] {
  const outer = record(message);
  if (outer?.type === 'tool_result') return [outer];
  if (outer?.type !== 'user') return [];
  const blocks = record(outer.message)?.content;
  if (!Array.isArray(blocks)) return [];
  return blocks.flatMap(block => {
    const result = record(block);
    return result?.type === 'tool_result' ? [result] : [];
  });
}

function imageResult(value: unknown): Record<string, unknown> | undefined {
  const result = record(value);
  if (result?.type === 'image_gen_tool_result' && result.status === 'completed') return result;
}

export function sdkGeneratedImages(result: Record<string, unknown>, toolId: string): SdkGeneratedImage[] {
  if (result.is_error) return [];
  let payload = imageResult(record(result._meta)?.rawResponse);
  if (!payload && Array.isArray(result.content)) {
    for (const entry of result.content) {
      if (entry?.type !== 'text' || typeof entry.text !== 'string' || !entry.text.trimStart().startsWith('{')) continue;
      try { payload = imageResult(JSON.parse(entry.text)); } catch { continue; }
      if (payload) break;
    }
  }
  if (!Array.isArray(payload?.images)) return [];
  return payload.images.flatMap((image, index) => {
    const uri = record(image)?.localPath;
    const file = typeof uri === 'string' && uri.length <= 2048 ? chatImageFile(uri) : undefined;
    const mediaType = file && imageMimeOf(file);
    if (typeof uri !== 'string' || !file || !mediaType) return [];
    return [{ type: 'artifact', id: `sdk-image-${toolId}-${index}`, name: path.basename(file), mediaType, uri }];
  });
}

function imageKey(uri: string): string | undefined {
  const file = chatImageFile(uri);
  return process.platform === 'win32' ? file?.toLowerCase() : file;
}

export function unlinkedSdkImages(images: Iterable<SdkGeneratedImage>, content: string): SdkGeneratedImage[] {
  const seen = new Set<string>();
  for (const line of content.split('\n')) {
    for (const { source } of localImageReferences(line)) {
      const key = imageKey(source);
      if (key) seen.add(key);
    }
  }
  return [...images].filter(image => {
    const key = imageKey(image.uri);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function restoreSdkImages(blocks: unknown, content: string): unknown {
  if (!Array.isArray(blocks)) return blocks;
  const saved = blocks as Block[];
  const images = saved.flatMap(block => block?.type === 'raw' && Array.isArray(block.entries)
    ? block.entries.flatMap(entry => entry?.channel === 'sdk:user' && !entry.truncated
      ? sdkToolResults(entry.payload).flatMap(result => typeof result.tool_use_id === 'string'
        ? sdkGeneratedImages(result, result.tool_use_id)
        : [])
      : [])
    : []);
  if (!images.length) return blocks;
  const existing = new Set(saved.flatMap(block => block?.type === 'artifact' && block.uri ? [imageKey(block.uri)] : []));
  const missing = unlinkedSdkImages(images.filter(image => !existing.has(imageKey(image.uri))), content);
  return missing.length ? [...blocks, ...missing] : blocks;
}
