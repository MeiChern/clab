import { createHash } from 'node:crypto';
import { git, worktreeArgs } from './worktree.js';
import type { WorkspaceFileDiff } from '../shared/worktree-review.js';

const diffOptions = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames'];
const names = (out: string) => out.split('\0').filter(Boolean);
export const reviewDigest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export async function readWorkspaceIndex(directory: string) {
  const [staged, unstaged, untracked, conflicts] = await Promise.all([
    git(worktreeArgs([...diffOptions, '--cached', '--name-only', '-z']), directory),
    git(worktreeArgs([...diffOptions, '--name-only', '-z']), directory),
    git(worktreeArgs(['ls-files', '--others', '--exclude-standard', '-z']), directory),
    git(['diff', '--name-only', '--diff-filter=U', '-z'], directory),
  ]);
  if (![staged, unstaged, untracked, conflicts].every(result => result.ok)) throw new Error('无法读取 Git 暂存区');
  const newFiles = names(untracked.stdout);
  return {
    stagedFiles: names(staged.stdout),
    unstagedFiles: [...new Set([...names(unstaged.stdout), ...newFiles])],
    newFiles,
    conflicted: !!conflicts.stdout,
  };
}

function splitPatch(patch: string) {
  const headers = [...patch.matchAll(/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@[^\n]*/gm)];
  if (!headers.length) return [];
  const fileHeader = patch.slice(0, headers[0].index);
  // A mode, creation or deletion is a file change. It is handled by the file-level action.
  if (/^(?:new file mode|deleted file mode|old mode|new mode) /m.test(fileHeader)) return [];
  return headers.map((header, i) => {
    const text = patch.slice(header.index, headers[i + 1]?.index);
    return { id: reviewDigest(fileHeader, text, String(i)), header: header[0], patch: text, apply: fileHeader + text };
  });
}

async function workspaceFile(directory: string, filename: string) {
  const index = await readWorkspaceIndex(directory);
  const isStaged = index.stagedFiles.includes(filename);
  const isUnstaged = index.unstagedFiles.includes(filename);
  const isNew = index.newFiles.includes(filename);
  if (!isStaged && !isUnstaged) throw new Error('此文件没有待处理改动');
  const read = async (staged: boolean) => {
    if (staged ? !isStaged : !isUnstaged) return '';
    const args = !staged && isNew
      ? [...diffOptions, '--binary', '--no-index', '--', '/dev/null', filename]
      : ['--literal-pathspecs', ...diffOptions, '--binary', ...(staged ? ['--cached'] : []), '--', filename];
    const result = await git(args, directory);
    if (!result.ok && !(isNew && !staged && result.stdout)) {
      throw new Error(result.stderr.trim() || '无法读取文件差异');
    }
    return result.stdout;
  };
  const [staged, unstaged] = await Promise.all([read(true), read(false)]);
  const revision = reviewDigest(filename, staged, unstaged, String(index.conflicted));
  return { staged, unstaged, revision, conflicted: index.conflicted };
}

const displayPatch = (patch: string) => ({
  patch: patch.slice(0, 180_000),
  hunks: splitPatch(patch).filter(hunk => hunk.patch.length <= 180_000)
    .map(({ id, header, patch }) => ({ id, header, patch })),
});

export async function readWorkspaceFile(directory: string, filename: string): Promise<WorkspaceFileDiff> {
  const diff = await workspaceFile(directory, filename);
  return { path: filename, revision: diff.revision, staged: displayPatch(diff.staged), unstaged: displayPatch(diff.unstaged) };
}

export async function changeWorkspaceIndex(
  directory: string, filename: string, revision: string, unstage: boolean, hunkId?: string,
) {
  const diff = await workspaceFile(directory, filename);
  const patch = unstage ? diff.staged : diff.unstaged;
  if (diff.revision !== revision || !patch) throw new Error('文件改动已更新，请重新查看差异');
  if (diff.conflicted) throw new Error('请先在工作树中处理 Git 冲突');
  const selected = hunkId ? splitPatch(patch).find(hunk => hunk.id === hunkId) : undefined;
  if (hunkId && !selected) throw new Error('该变更块已更新或需要按文件处理');
  const result = selected
    ? await git(['apply', '--cached', '--whitespace=nowarn', ...(unstage ? ['--reverse'] : []), '-'], directory, selected.apply)
    : await git(['--literal-pathspecs', ...(unstage
      ? (await git(['rev-parse', '--verify', 'HEAD'], directory)).ok ? ['restore', '--staged'] : ['rm', '--cached', '--force']
      : ['add', '-A']), '--', filename], directory);
  if (!result.ok) throw new Error(result.stderr.trim() || 'Git 暂存操作失败');
}

export async function commitStagedWorkspace(directory: string, value: unknown) {
  const subject = typeof value === 'string' ? value.trim() : '';
  if (!subject || subject.length > 256 || /[\r\n\0]/.test(subject)) throw new Error('请输入 1 至 256 字的单行提交信息');
  const { stagedFiles, conflicted } = await readWorkspaceIndex(directory);
  if (conflicted) throw new Error('请先处理 Git 冲突');
  if (!stagedFiles.length) throw new Error('请先暂存要提交的改动');
  const result = await git(['commit', '-m', subject], directory);
  if (!result.ok) throw new Error(result.stderr.trim() || 'Git 提交失败');
}
