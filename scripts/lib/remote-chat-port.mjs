let fixture;

export function initialize(data) {
  fixture = data;
}

export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (url !== fixture.url) return loaded;

  const source = typeof loaded.source === 'string' ? loaded.source : Buffer.from(loaded.source).toString('utf8');
  const isolated = source.replace(/\bREMOTE_CHAT_PORT\s*=\s*\d+/, `REMOTE_CHAT_PORT = ${fixture.port}`);
  if (isolated === source) throw new Error('Could not set the isolated remote chat port');
  return { ...loaded, source: isolated };
}
