export type FormulaEvidence = {
  path: string;
  startLine: number;
  endLine: number;
  basis: string;
  check?: string;
};

export const FORMULA_REVIEW_PROMPT = [
  'If you change a key scientific, statistical, or numerical formula in a project file, append a fenced clab-formula-review JSON array to your final reply.',
  'Each entry has path (workspace-relative), startLine and endLine (1-based lines after your edit), basis (the formula and its source, specification, or derivation), and optionally check (the test inputs, expected value and actual result, if you ran it).',
  'Use the reply language, give a real citation or derivation, and report only checks you actually ran. Do not append the block for other changes or when you did not edit the formula.',
].join(' ');

export function readFormulaEvidence(text: string): FormulaEvidence[] {
  const evidence: FormulaEvidence[] = [];
  for (const block of text.matchAll(/^```clab-formula-review[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/gm)) {
    if (block[1].length > 24_000) continue;
    let entries: unknown;
    try { entries = JSON.parse(block[1]); } catch { continue; }
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const { path, startLine, endLine, basis, check } = entry;
      if (typeof path !== 'string' || path.length > 1_024 || !Number.isSafeInteger(startLine) || startLine < 1 ||
        !Number.isSafeInteger(endLine) || endLine < startLine || typeof basis !== 'string' || !basis.trim()) continue;
      evidence.push({
        path: path.trim().replace(/\\/g, '/').replace(/^\.\//, ''), startLine, endLine,
        basis: basis.trim().slice(0, 3_000),
        check: typeof check === 'string' ? check.trim().slice(0, 3_000) || undefined : undefined,
      });
      if (evidence.length === 12) return evidence;
    }
  }
  return evidence;
}

export function hideFormulaEvidence(text: string): string {
  return text.replace(/^```clab-formula-review[ \t]*(?:\r?\n|$)[\s\S]*?(?:^```[ \t]*\r?$|$(?![\s\S]))/gm, '');
}
