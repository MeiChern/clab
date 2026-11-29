import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const GOOGLE_AUTH_URL = 'https://oauth2.googleapis.com/token';

/** Go 的 ACP 进程读取代理环境变量，Windows 浏览器则读取系统代理。 */
export function antigravityNetworkEnv(env: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  return withSystemHttpsProxy(env, new URL(GOOGLE_AUTH_URL));
}

export async function withSystemHttpsProxy(env: NodeJS.ProcessEnv, target: URL): Promise<NodeJS.ProcessEnv> {
  if (process.platform !== 'win32' || env.HTTPS_PROXY || env.https_proxy) return env;
  try {
    const url = (target.origin + target.pathname).replaceAll("'", "''");
    const { stdout } = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `[Net.WebRequest]::DefaultWebProxy.GetProxy([uri]'${url}').AbsoluteUri`,
    ], { windowsHide: true, timeout: 2500, maxBuffer: 4096 });
    const proxy = new URL(stdout.trim());
    if (!['http:', 'https:'].includes(proxy.protocol) || proxy.username || proxy.password ||
      proxy.origin === target.origin) return env;
    return { ...env, HTTPS_PROXY: proxy.origin };
  } catch {
    return env;
  }
}

/** 对同一个 HTTPS 端点做匿名 HEAD，避免把网络故障误判成登录失效。 */
export async function googleLoginUnreachable(env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    const { stdout } = await exec(process.platform === 'win32' ? 'curl.exe' : 'curl', [
      '--disable', '--silent', '--head', '--max-time', '4', '--output', process.platform === 'win32' ? 'NUL' : '/dev/null',
      '--write-out', '%{http_code}', GOOGLE_AUTH_URL,
    ], { env: { ...env, ALL_PROXY: undefined, all_proxy: undefined }, windowsHide: true, timeout: 5000, maxBuffer: 4096 });
    const status = Number(stdout.trim());
    return status === 0 || status === 407 || status >= 500;
  } catch (error) {
    // curl 未安装或无法启动时缺少网络证据，保留 CLI 的原始判断。
    const failure = error as { code?: number | string; killed?: boolean };
    return failure.killed === true || typeof failure.code === 'number';
  }
}

export const ANTIGRAVITY_GOOGLE_CONNECTION_ERROR = 'Antigravity 连接 Google 登录服务超时或失败，请检查网络或代理后重试。';
