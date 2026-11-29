import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexImageTags, localImageReferences, MARKDOWN_IMAGE_LINE } from '../../shared/markdown-image.js';
import { imageMimeOf, readFileInside } from '../fs.js';
import type { LibraryConversation, LibraryMessage } from './store.js';

let codexVisualizations: string[] | undefined;

function codexImageRoots() {
  if (codexVisualizations) return codexVisualizations;
  let windowsHome: string | undefined;
  // A desktop process started before the setting changed can have an older environment.
  if (process.platform === 'win32' && !process.env.CODEX_HOME) {
    try {
      const result = execFileSync('reg.exe', ['query', 'HKCU\\Environment', '/v', 'CODEX_HOME'], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 1500,
      });
      windowsHome = /^\s*CODEX_HOME\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/im.exec(result)?.[1]
        ?.replace(/%([^%]+)%/g, (literal, name: string) => process.env[name] ?? literal);
    } catch {
      // Use the default if the preference is absent.
    }
  }
  codexVisualizations = [process.env.CODEX_HOME, windowsHome, path.join(homedir(), '.codex')]
    .filter((root): root is string => Boolean(root && path.isAbsolute(root) && !/^[\\/]{2}/.test(root)))
    .map(root => path.join(root, 'visualizations'));
  return codexVisualizations;
}

function normalizeImageSource(source: string): string | null {
  try {
    const value = (/^file:/i.test(source) ? fileURLToPath(source) : decodeURIComponent(source)).replace(/\\/g, '/');
    const normalized = process.platform === 'win32' ? value.replace(/^\/([a-z]:\/)/i, '$1') : value;
    if (/^\/\/|[\u0000-\u001f]/.test(normalized) ||
      /:/.test(normalized.replace(/^[a-z]:\//i, ''))) return null;
    return imageMimeOf(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

export function resolveMessageImage(
  project: string | null, codex: boolean,
  message: Pick<LibraryMessage, 'role' | 'content' | 'segments'>, source: string, referencedArtifact = false,
) {
  const filename = normalizeImageSource(source);
  if (!filename) return null;
  const isAttachment = codex && message.role === 'user' &&
    [...message.content.matchAll(codexImageTags())].some(tag => tag[1] === source);
  const bodies = [message.content, ...(message.segments ?? [])
    .flatMap(segment => segment?.kind === 'text' && typeof segment.text === 'string' ? [segment.text] : [])];
  if (!referencedArtifact && !isAttachment && !bodies.some(body => body.split('\n').some(line => {
    const image = MARKDOWN_IMAGE_LINE.exec(line.replace(/^[ \t]*\[P\d{2,}\][ \t]+/, ''));
    return (image && (image[2] ?? image[3]) === source) ||
      localImageReferences(line).some(link => link.source === source);
  }))) return null;

  const roots = project && path.isAbsolute(project) && !/^[\\/]{2}/.test(project) ? [project] : [];
  const absolute = path.isAbsolute(filename);
  if (absolute && codex) {
    if (/[/\\]visualizations[/\\]/i.test(filename)) roots.push(...codexImageRoots());
    if (isAttachment && /^codex-clipboard-[\da-f-]+\.(?:png|jpe?g|gif|webp|bmp|avif)$/i.test(path.basename(filename))) {
      if (path.relative(tmpdir(), path.dirname(filename)) === '') roots.push(tmpdir());
    }
  }
  for (const root of roots) {
    const relative = absolute ? path.relative(root, filename) : filename.replace(/^\.\.\/visuals\//, 'visuals/');
    const result = readFileInside(root, relative);
    if (!('error' in result) && result.kind === 'image') return result;
  }
  return null;
}

export function resolveLibraryImage(conversation: LibraryConversation, message: LibraryMessage, source: string) {
  return resolveMessageImage(conversation.project_dir, conversation.agent === 'codex' || conversation.source === 'codex',
    message, source);
}
