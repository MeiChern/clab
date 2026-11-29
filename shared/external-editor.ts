export type ExternalEditorOption = {
  id: string;
  label: string;
  supportsLine: boolean;
};

export type ExternalEditorPreferences = {
  defaultId: string;
  editors: ExternalEditorOption[];
};

export type OpenInEditorResult = 'line' | 'file' | 'unavailable' | 'system-restricted' | 'failed';

export type ExternalEditorBridge = {
  listExternalEditors(): Promise<ExternalEditorPreferences | null>;
  setDefaultExternalEditor(id: string): Promise<ExternalEditorPreferences | null>;
  chooseCustomExternalEditor(): Promise<ExternalEditorPreferences | null>;
  openInEditor(path: string, line?: number, editor?: string): Promise<OpenInEditorResult>;
};
