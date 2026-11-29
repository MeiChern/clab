export type VerificationCase = {
  input: string;
  expected: string;
  actual: string;
  status: 'pass' | 'fail';
};

export function readVerificationCases(output: string | null): VerificationCase[] {
  const cases: VerificationCase[] = [];
  for (const line of output?.split(/\r?\n/) ?? []) {
    const text = line.trim();
    if (text.startsWith('CLAB_VERIFY_CASE ')) {
      let value: unknown;
      try { value = JSON.parse(text.slice('CLAB_VERIFY_CASE '.length)); } catch { continue; }
      if (!value || typeof value !== 'object' || !('input' in value) || !('expected' in value) || !('actual' in value) ||
        !('status' in value) || (value.status !== 'pass' && value.status !== 'fail')) continue;
      const display = (field: unknown) => typeof field === 'string' ? field : JSON.stringify(field);
      cases.push({ input: display(value.input), expected: display(value.expected), actual: display(value.actual), status: value.status });
      continue;
    }

    const test = /^Input (.+?)\s+\|\s+expected (.+?)\s+\|\s+actual (.+?)\s+\|\s+(PASS|FAIL)$/.exec(text);
    if (test) cases.push({ input: test[1], expected: test[2], actual: test[3], status: test[4] === 'PASS' ? 'pass' : 'fail' });
  }
  return cases.sort((left, right) => Number(left.status === 'pass') - Number(right.status === 'pass'));
}
