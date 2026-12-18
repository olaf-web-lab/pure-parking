import { CapacitorHttp } from '@capacitor/core';
import { isCapacitorNative } from './api';

export interface DirectHttpOptions {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  disableRedirects?: boolean;
  signal?: AbortSignal;
  skipStringifyJsonData?: boolean;
}

export interface DirectHttpResult {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  text: string;
  jsonData?: unknown;
  url?: string;
}

const WEB_UNSAFE_HEADERS = new Set([
  'user-agent',
  'referer',
  'cookie',
  'content-length',
  'origin',
  'x-requested-with',
  'x-xsrf-token',
]);

export const WEB_CORS_DIRECT_CITIES = new Set([
  'Taoyuan',
  'Taichung',
  'TaitungCounty',
  'LienchiangCounty',
]);

export const DIRECT_CAPACITOR_CITIES = new Set([
  'Taipei',
  'NewTaipei',
  'Kaohsiung',
  'Tainan',
  'Taoyuan',
  'ChanghuaCounty',
  'Hsinchu',
  'HsinchuCounty',
  'MiaoliCounty',
  'NantouCounty',
  'YunlinCounty',
  'Chiayi',
  'ChiayiCounty',
  'Taichung',
  'Keelung',
  'YilanCounty',
  'TaitungCounty',
  'LienchiangCounty',
]);

export function canDirectFetchCity(city: string): boolean {
  if (isCapacitorNative()) {
    return DIRECT_CAPACITOR_CITIES.has(city);
  }
  return WEB_CORS_DIRECT_CITIES.has(city);
}

function normalizeHeaders(raw: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === 'string') {
      out[key.toLowerCase()] = value;
    }
  }
  return out;
}

export function extractCookiePairsFromSetCookie(rawSetCookie: string): string {
  if (!rawSetCookie) return '';
  // Split multiple cookies while ignoring commas inside Expires=Thu, 01 Jan 1970...
  const parts = rawSetCookie.split(/,(?=\s*[^;=,\s]+=)/);
  const pairs: string[] = [];
  for (const part of parts) {
    const firstSemi = part.indexOf(';');
    const nameValue = (firstSemi >= 0 ? part.slice(0, firstSemi) : part).trim();
    if (nameValue && nameValue.includes('=')) {
      pairs.push(nameValue);
    }
  }
  return pairs.join('; ');
}

export async function clientHttpRequest(options: DirectHttpOptions): Promise<DirectHttpResult> {
  const method = options.method ?? 'GET';
  const timeoutMs = options.timeoutMs ?? 12000;

  if (options.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }

  if (isCapacitorNative()) {
    const reqPromise = CapacitorHttp.request({
      url: options.url,
      method,
      headers: {
        'User-Agent': 'ParkPulseTW/1.0',
        ...(options.headers ?? {}),
      },
      data: options.body,
      connectTimeout: Math.min(timeoutMs, 12000),
      readTimeout: timeoutMs,
      disableRedirects: options.disableRedirects,
      responseType: 'text',
    });

    const resp = options.signal
      ? await new Promise<Awaited<typeof reqPromise>>((resolve, reject) => {
          const onAbort = () => reject(new DOMException('Aborted', 'AbortError'));
          options.signal?.addEventListener('abort', onAbort, { once: true });
          reqPromise.then(
            (res) => {
              options.signal?.removeEventListener('abort', onAbort);
              resolve(res);
            },
            (err) => {
              options.signal?.removeEventListener('abort', onAbort);
              reject(err);
            }
          );
        })
      : await reqPromise;

    const ok = resp.status >= 200 && resp.status < 300;
    const isStringData = typeof resp.data === 'string';
    const text = isStringData
      ? resp.data
      : options.skipStringifyJsonData || resp.data === undefined || resp.data === null
        ? ''
        : JSON.stringify(resp.data);

    return {
      status: resp.status,
      ok,
      headers: normalizeHeaders(resp.headers),
      text,
      jsonData: isStringData ? undefined : resp.data,
      url: typeof resp.url === 'string' ? resp.url : undefined,
    };
  }

  const webHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    if (!WEB_UNSAFE_HEADERS.has(k.toLowerCase())) {
      webHeaders[k] = v;
    }
  }

  const controller = new AbortController();
  const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);
  const onParentAbort = () => controller.abort();
  options.signal?.addEventListener('abort', onParentAbort, { once: true });

  try {
    const resp = await fetch(options.url, {
      method,
      headers: webHeaders,
      body: options.body,
      signal: controller.signal,
      cache: 'no-store',
    });

    const text = await resp.text();
    const headers: Record<string, string> = {};
    resp.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    return {
      status: resp.status,
      ok: resp.ok,
      headers,
      text,
    };
  } finally {
    window.clearTimeout(timeoutId);
    options.signal?.removeEventListener('abort', onParentAbort);
  }
}

export async function clientRequestJson<T = unknown>(
  options: DirectHttpOptions,
  errorLabel: string
): Promise<T> {
  const res = await clientHttpRequest({ ...options, skipStringifyJsonData: true });
  if (!res.ok) {
    throw new Error(`${errorLabel} (${res.status})`);
  }
  if (res.jsonData !== undefined) {
    return res.jsonData as T;
  }
  const trimmed = res.text.trimStart();
  if (!trimmed || trimmed.startsWith('<')) {
    throw new Error(`${errorLabel} 回傳非 JSON 格式`);
  }
  return JSON.parse(res.text) as T;
}
