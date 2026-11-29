import { parseNumericCell, plainCellText, type AnswerTableSegment } from './renderPlan';

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function tableClipboardFormats(table: AnswerTableSegment): { text: string; html: string } {
  const rows = [table.header, ...table.rows].map(row =>
    row.map(cell => plainCellText(cell).replace(/[\t\r\n]+/g, ' ')),
  );
  const [header, ...body] = rows;
  const text = rows.map(row => row.map(value => {
    // Keep formula-like labels literal when pasting the plain-text fallback into a spreadsheet.
    const safe = /^[=+@-]/.test(value) && parseNumericCell(value) === null ? `'${value}` : value;
    return safe.includes('"') ? `"${safe.replace(/"/g, '""')}"` : safe;
  }).join('\t')).join('\r\n');

  const headings = header.map(value => `<th>${escapeHtml(value)}</th>`).join('');
  const data = body.map(row => `<tr>${row.map((value, column) => {
    const numeric = table.numeric[column] && parseNumericCell(value) !== null;
    // Excel uses the text format for dates, identifiers, and other literal values.
    const format = numeric ? '' : ` style='mso-number-format:"\\@"' x:str=""`;
    return `<td${format}>${escapeHtml(value)}</td>`;
  }).join('')}</tr>`).join('');
  const html = `<table xmlns:x="urn:schemas-microsoft-com:office:excel"><thead><tr>${headings}</tr></thead><tbody>${data}</tbody></table>`;
  return { text, html };
}
