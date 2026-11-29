export function cleanPaperText(input: string | null | undefined): string {
  return String(input ?? '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    .trim();
}

/** Some PDF imports used a page number as their title. Zotero-style file
 * names still preserve the paper title after the author and year. */
export function normalizePaperTitle(title: string | null, sourceUrl: string | null, docId: string): string {
  const clean = cleanPaperText(title);
  if (clean && !/^第\s*\d+\s*页/u.test(clean) && clean.length >= 6) return clean;
  const file = (sourceUrl || '').split(/[\\/]/).pop() || '';
  const stem = file.replace(/\.[a-zA-Z0-9]{2,5}$/i, '');
  const fromFile = stem.replace(/^.{1,160}?\s*[-–—]\s*(?:19|20)\d{2}\s*[-–—]\s*(.+)$/u, '$1')
    .replace(/^\d+[_-]+/, '').replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleanPaperText(fromFile.length >= 6 ? fromFile : docId.slice(0, 80));
}
