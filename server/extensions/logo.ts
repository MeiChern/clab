import fs from 'node:fs';
import path from 'node:path';
import type { ExtensionSource } from './store.js';

const MAX_ICON_BYTES = 2 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
};

function boundedFile(root: string, relative: string, maxSize: number): string | undefined {
  if (path.isAbsolute(relative)) return;
  try {
    const file = fs.realpathSync(path.resolve(root, relative));
    const location = path.relative(root, file);
    if (location === '..' || location.startsWith('..' + path.sep) || path.isAbsolute(location)) return;
    const stat = fs.statSync(file);
    if (stat.isFile() && stat.size > 0 && stat.size <= maxSize) return file;
  } catch { /* A local asset may have moved or been removed. */ }
}

function declaredIcons(root: string): string[] {
  const file = boundedFile(root, 'agents/openai.yaml', 32 * 1024);
  if (!file) return [];
  try {
    const metadata = fs.readFileSync(file, 'utf8');
    const ui = /^interface:[^\r\n]*\r?\n((?:[ \t]+[^\r\n]*\r?\n?|\r?\n)*)/m.exec(metadata)?.[1] ?? '';
    return ['icon_small', 'icon_large'].flatMap(key => {
      const value = new RegExp(`^[ \\t]+${key}:[ \\t]*(?:"([^"]+)"|'([^']+)'|([^#\\r\\n]+))`, 'm').exec(ui);
      return value ? [(value[1] ?? value[2] ?? value[3]).trim()] : [];
    });
  } catch { return []; }
}

function namedIcons(root: string, name: string): string[] {
  const slug = (name.split('/').pop() ?? '').toLowerCase();
  const names = [`${slug}-icon`, `${slug}-logo`, 'icon', 'logo'];
  return ['assets', '.'].flatMap(dir => {
    try {
      const entries = new Map(fs.readdirSync(path.join(root, dir)).map(file => [file.toLowerCase(), file]));
      return names.flatMap(name => Object.keys(IMAGE_TYPES).flatMap(ext => {
        const file = entries.get(name + ext);
        return file ? [path.join(dir, file)] : [];
      }));
    } catch { return []; }
  });
}

function findImage(root: string, candidates: string[]): { file: string; type: string } | undefined {
  for (const candidate of candidates) {
    const type = IMAGE_TYPES[path.extname(candidate).toLowerCase()];
    const file = type && boundedFile(root, candidate, MAX_ICON_BYTES);
    if (file) return { file, type };
  }
}

function pluginLogo(skillRoot: string, name: string) {
  const separator = name.indexOf('/');
  if (separator < 1) return;
  const pluginName = name.slice(0, separator);
  const skillsDir = path.dirname(skillRoot);
  const pluginRoot = path.dirname(skillsDir);
  for (const manifestPath of [
    '.codex-plugin/plugin.json', '.qoder-plugin/plugin.json', '.zcode-plugin/plugin.json',
    '.claude-plugin/plugin.json', 'plugin.json', 'package.json',
  ]) {
    const file = boundedFile(pluginRoot, manifestPath, 128 * 1024);
    if (!file) continue;
    try {
      const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (manifest.name !== pluginName) continue;
      const declaredSkills = typeof manifest.skills === 'string' ? manifest.skills : 'skills';
      if (path.resolve(pluginRoot, declaredSkills) !== skillsDir) continue;
      const candidates = [
        manifest.interface?.composerIcon, manifest.interface?.logo, manifest.icon, manifest.logo,
      ].filter((value): value is string => typeof value === 'string');
      return findImage(pluginRoot, candidates) ?? findImage(pluginRoot, namedIcons(pluginRoot, pluginName));
    } catch { /* Try the next manifest if the package metadata is unreadable. */ }
  }
}

export function skillLogo(name: string, sources: readonly ExtensionSource[]): { file: string; type: string } | undefined {
  const roots: string[] = [];
  for (const source of sources) {
    if (!path.isAbsolute(source.path)) continue;
    let root: string;
    try { root = fs.realpathSync(source.path); } catch { continue; }
    roots.push(root);
    const logo = findImage(root, declaredIcons(root)) ?? findImage(root, namedIcons(root, name));
    if (logo) return logo;
  }
  for (const root of roots) {
    const logo = pluginLogo(root, name);
    if (logo) return logo;
  }
}

export function mcpEmbeddedLogo(configJson: string | null): string | undefined {
  if (!configJson) return;
  try {
    const config = JSON.parse(configJson);
    const icons = config?.serverInfo?.icons ?? config?.icons;
    if (!Array.isArray(icons)) return;
    return icons.map(icon => icon?.src).find(src =>
      typeof src === 'string' && src.length <= MAX_ICON_BYTES * 4 / 3 + 64 &&
      /^data:image\/(?:png|jpe?g|webp|svg\+xml);base64,[a-z0-9+/]+=*$/i.test(src),
    );
  } catch { return; }
}
