/** A local file reference may be relative to the workspace, absolute, or a file URL. */
export function chatLocalFile(source: string): string | undefined {
  if (!source || source.length > 4096) return;
  const fileUrl = /^file:\/\/\//i.test(source);
  if (fileUrl && /[?#]/.test(source)) return;
  let file: string;
  try {
    file = decodeURIComponent(fileUrl ? source.slice(7) : source).replace(/\\/g, '/');
  } catch {
    return;
  }
  if (fileUrl) file = file.replace(/^\/(?=[A-Za-z]:\/)/, '');
  const withoutDrive = file.replace(/^[A-Za-z]:\//, '');
  if (!file.startsWith('//') && !/[:\u0000-\u001f\u007f]/u.test(withoutDrive) &&
      !file.split('/').includes('..')) return file;
}
