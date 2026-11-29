export type OfficePreview = {
  kind: 'document' | 'spreadsheet' | 'presentation';
  sections: Array<{ title: string; lines?: string[]; rows?: string[][]; rowNumbers?: number[] }>;
  limited: boolean;
};
