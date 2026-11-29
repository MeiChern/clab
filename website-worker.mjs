const installer = 'Clab-0.1.0-x64-setup.exe';
const installerSize = '185165034';
const releaseUrl = `https://github.com/Rimagination/clab/releases/download/0.1.0/${installer}`;

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== `/download/${installer}`) {
      return env.ASSETS.fetch(request);
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
    }

    const requestHeaders = new Headers({ 'Accept-Encoding': 'identity' });
    for (const name of ['Range', 'If-Range']) {
      const value = request.headers.get(name);
      if (value) requestHeaders.set(name, value);
    }

    let upstream;
    try {
      upstream = await fetch(releaseUrl, { method: request.method, headers: requestHeaders, redirect: 'follow' });
    } catch {
      return new Response('Installation package is temporarily unavailable.', { status: 502 });
    }

    if (upstream.status === 416) {
      await upstream.body?.cancel();
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${installerSize}` } });
    }
    const length = upstream.headers.get('Content-Length');
    if (![200, 206].includes(upstream.status) || (upstream.status === 200 && length && length !== installerSize)) {
      await upstream.body?.cancel();
      return new Response('Installation package is temporarily unavailable.', { status: 502 });
    }

    const headers = new Headers({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${installer}"`,
      'Cache-Control': 'public, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Accept-Ranges': 'bytes',
    });
    for (const name of ['Content-Length', 'Content-Range', 'ETag', 'Last-Modified']) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};
