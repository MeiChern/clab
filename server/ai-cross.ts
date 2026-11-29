/** Use the model family, since several clients can serve a model from the same provider. */
export function aiCrossModelVendor(model: string | undefined): string | undefined {
  const name = model?.toLowerCase().trim().split(/[/:]/).at(-1);
  if (!name) return undefined;
  if (/^(?:gpt-|o[134](?:-|$))/.test(name)) return 'OpenAI';
  if (/^claude(?:-|$)/.test(name)) return 'Anthropic';
  if (/^gemini(?:-|$)/.test(name)) return 'Google';
  if (/^deepseek(?:-|$)/.test(name)) return 'DeepSeek';
  if (/^(?:qwen|qwq)/.test(name)) return 'Alibaba';
  if (/^glm(?:-|\d)/.test(name)) return 'Z.AI';
  if (/^kimi(?:-|$)/.test(name)) return 'Moonshot';
  if (/^minimax(?:-|$)/.test(name)) return 'MiniMax';
  if (/^mimo(?:-|$)/.test(name)) return 'Xiaomi';
}
