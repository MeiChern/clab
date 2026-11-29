import { app, shell } from 'electron';
import { spawn } from 'node:child_process';
import { accessSync, constants, lstatSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { basename, delimiter, extname, isAbsolute, join, parse } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import type { ExternalEditorOption, ExternalEditorPreferences, OpenInEditorResult } from '../shared/external-editor.js';

type Launch = { executable: string; args: (file: string, line?: number) => string[] } | { protocol: string };
type Editor = ExternalEditorOption & { launch?: Launch };
type Saved = { defaultId?: string; custom?: string };
const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';
const systemEditor: Editor = { id: 'system', label: '', supportsLine: false };
const runnableExtensions = new Set(['.exe', '.com', '.scr', '.bat', '.cmd', '.ps1', '.psm1', '.psd1', '.vbs', '.vbe',
  '.js', '.jse', '.wsf', '.wsh', '.hta', '.msi', '.msp', '.reg', '.lnk', '.url', '.desktop', '.command', '.sh',
  '.pif', '.cpl', '.msc', '.application', '.appref-ms', '.scf', '.inf', '.gadget', '.chm', '.jar']);

function settingsPath() {
  return join(app.getPath('userData'), 'external-editor.json');
}

function readSettings(): Saved {
  try {
    const value = JSON.parse(readFileSync(settingsPath(), 'utf8'));
    return {
      defaultId: typeof value?.defaultId === 'string' ? value.defaultId : undefined,
      custom: typeof value?.custom === 'string' ? value.custom : undefined,
    };
  } catch { return {}; }
}

function saveSettings(settings: Saved) {
  const path = settingsPath();
  const temporary = `${path}.tmp`;
  writeFileSync(temporary, JSON.stringify(settings), { mode: 0o600 });
  renameSync(temporary, path);
}

function executable(path: string) {
  if (!isAbsolute(path) || (windows && extname(path).toLowerCase() !== '.exe')) return false;
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, windows ? constants.F_OK : constants.X_OK);
    return true;
  } catch { return false; }
}

function findExecutable(names: string[], installedPaths: string[] = []) {
  const folders = (process.env.PATH ?? '').split(delimiter).map(folder => folder.replace(/^"|"$/g, '')).filter(folder => isAbsolute(folder));
  return [...installedPaths, ...folders.flatMap(folder => names.map(name => join(folder, name)))].find(executable);
}

function windowsPaths(...relative: string[]) {
  if (!windows) return [];
  const appVolume = parse(app.getAppPath()).root;
  const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs'), appVolume && join(appVolume, 'Program Files')];
  return [...new Set(roots.filter((root): root is string => !!root))].flatMap(root => relative.map(candidate => join(root, candidate)));
}

function macPaths(relative: string) {
  return mac ? [join('/Applications', relative), join(homedir(), 'Applications', relative)] : [];
}

function pyCharmPaths() {
  return windowsPaths('JetBrains').flatMap(root => {
    try {
      return readdirSync(root, { withFileTypes: true }).filter(item => item.isDirectory() && /^PyCharm\b/i.test(item.name))
        .map(item => join(root, item.name, 'bin', 'pycharm64.exe')).reverse();
    } catch { return []; }
  });
}

function installedEditors(settings: Saved) {
  const editors = [systemEditor];
  const register = (id: string, label: string, supportsLine: boolean, program: string | undefined,
    args: (file: string, line?: number) => string[]) => {
    if (program) editors.push({ id, label, supportsLine, launch: { executable: program, args } });
  };
  for (const variant of [
    { id: 'vscode', label: 'VS Code', command: 'code', binary: 'Code.exe', directory: 'Microsoft VS Code', bundle: 'Visual Studio Code' },
    { id: 'vscode-insiders', label: 'VS Code Insiders', command: 'code-insiders', binary: 'Code - Insiders.exe', directory: 'Microsoft VS Code Insiders', bundle: 'Visual Studio Code - Insiders' },
  ]) {
    if (app.getApplicationNameForProtocol(`${variant.id}://file/`)) {
      editors.push({ id: variant.id, label: variant.label, supportsLine: true, launch: { protocol: variant.id } });
    } else {
      const binary = findExecutable(windows ? [variant.binary] : [variant.command], windowsPaths(join(variant.directory, variant.binary))
        .concat(macPaths(`${variant.bundle}.app/Contents/Resources/app/bin/${variant.command}`)));
      register(variant.id, variant.label, true, binary, (file, line) => line === undefined ? [file] : ['--goto', `${file}:${line}:1`]);
    }
  }
  register('rstudio', 'RStudio', false, findExecutable(windows ? ['rstudio.exe'] : ['rstudio'],
    windowsPaths('RStudio/rstudio.exe', 'RStudio/bin/rstudio.exe').concat(macPaths('RStudio.app/Contents/MacOS/RStudio'))), file => [file]);
  register('pycharm', 'PyCharm', true, findExecutable(windows ? ['pycharm64.exe'] : ['pycharm', 'pycharm.sh'],
    pyCharmPaths().concat(macPaths('PyCharm.app/Contents/MacOS/pycharm'))),
  (file, line) => line === undefined ? [file] : ['--line', String(line), '--column', '1', file]);
  if (windows) register('notepadpp', 'Notepad++', true, findExecutable(['notepad++.exe'], windowsPaths('Notepad++/notepad++.exe')),
    (file, line) => line === undefined ? [file] : [`-n${line}`, file]);

  if (settings.custom) {
    const label = basename(settings.custom).replace(/\.(exe|app)$/i, '');
    if (executable(settings.custom)) register('custom', label, false, settings.custom, file => [file]);
    else if (isAppBundle(settings.custom)) {
      const bundle = settings.custom;
      register('custom', label, false, '/usr/bin/open', file => ['-a', bundle, file]);
    }
  }
  return editors;
}

function isAppBundle(path: string) {
  if (!mac || !isAbsolute(path) || extname(path).toLowerCase() !== '.app') return false;
  try { return statSync(path).isDirectory(); } catch { return false; }
}

function toPreferences(settings: Saved, editors = installedEditors(settings)): ExternalEditorPreferences {
  return {
    defaultId: editors.some(editor => editor.id === settings.defaultId) ? settings.defaultId! : systemEditor.id,
    editors: editors.map(({ id, label, supportsLine }) => ({ id, label, supportsLine })),
  };
}

export function listExternalEditors() {
  return toPreferences(readSettings());
}

export function setDefaultExternalEditor(id: string) {
  const settings = readSettings();
  const editors = installedEditors(settings);
  if (!editors.some(editor => editor.id === id)) return null;
  const updated = { ...settings, defaultId: id };
  saveSettings(updated);
  return toPreferences(updated, editors);
}

export function setCustomExternalEditor(path: string) {
  if (!executable(path) && !isAppBundle(path)) return null;
  const settings = { custom: path, defaultId: 'custom' };
  saveSettings(settings);
  return toPreferences(settings);
}

export async function openInExternalEditor(file: string, line: number | undefined, id?: string): Promise<OpenInEditorResult> {
  try {
    if (!isAbsolute(file) || !lstatSync(file).isFile()) return 'failed';
    const settings = readSettings();
    const editors = installedEditors(settings);
    const editor = editors.find(item => item.id === (id ?? toPreferences(settings, editors).defaultId));
    if (!editor) return 'unavailable';
    const located = editor.supportsLine ? line : undefined;
    if (!editor.launch) {
      if (runnableExtensions.has(extname(file).toLowerCase()) || (!windows && (lstatSync(file).mode & 0o111))) return 'system-restricted';
      return await shell.openPath(file) ? 'failed' : 'file';
    }
    if ('protocol' in editor.launch) {
      const url = pathToFileURL(file);
      const pathname = url.host ? `//${url.host}${url.pathname}` : url.pathname;
      await shell.openExternal(`${editor.launch.protocol}://file${pathname}${located ? `:${located}:1` : ''}`);
    } else {
      const { executable, args } = editor.launch;
      const child = spawn(executable, args(file, located), { detached: true, shell: false, stdio: 'ignore' });
      if (!await new Promise<boolean>(resolve => {
        child.once('error', () => resolve(false));
        child.once('spawn', () => { child.unref(); resolve(true); });
      })) return 'failed';
    }
    return located === undefined ? 'file' : 'line';
  } catch { return 'failed'; }
}
