import dd from 'dingtalk-jsapi';

export function isInDingTalkClient(): boolean {
  try {
    const platform = dd?.env?.platform;
    if (platform && platform !== 'notInDingTalk') {
      return true;
    }
  } catch {
    // ignore
  }
  return /DingTalk/i.test(window.navigator.userAgent || '');
}

export function readUrlParam(name: string): string | null {
  try {
    const params = new URLSearchParams(window.location.search);
    const val = params.get(name) ?? params.get(name.toLowerCase());
    return val ? val.trim() : null;
  } catch {
    return null;
  }
}

/**
 * 过滤钉钉未替换的模板占位符（如 "$CORPID$"、"${corpid}"）等非法值，
 * 优先取合法 URL 参数，否则自动回退到服务端权威配置的 corpId。
 */
export function resolveValidCorpId(
  urlCorpId: string | null | undefined,
  serverCorpId: string | null | undefined
): string | null {
  const isValid = (v: string | null | undefined): v is string =>
    Boolean(v && /^ding[a-zA-Z0-9_-]{6,}$/.test(v.trim()));

  if (isValid(urlCorpId)) return urlCorpId.trim();
  if (isValid(serverCorpId)) return serverCorpId.trim();
  return null;
}

export function requestDingTalkAuthCode(corpId: string, timeoutMs = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (ok: boolean, val: unknown) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      if (ok && typeof val === 'string' && val.trim()) {
        resolve(val.trim());
      } else {
        const msg =
          val instanceof Error
            ? val.message
            : typeof val === 'object' && val !== null && 'errorMessage' in val
              ? String((val as { errorMessage?: unknown }).errorMessage)
              : typeof val === 'string'
                ? val
                : '钉钉免登授权失败，请从钉钉工作台进入本应用';
        reject(new Error(msg));
      }
    };

    const timer = window.setTimeout(() => {
      done(false, '获取钉钉免登授权超时，请检查是否在钉钉客户端工作台中打开');
    }, timeoutMs);

    try {
      dd.error((err) => done(false, err));
      dd.ready(() => {
        try {
          const maybePromise = dd.runtime.permission.requestAuthCode({
            corpId,
            onSuccess: (res) => done(true, res?.code),
            onFail: (err) => done(false, err),
          });
          if (maybePromise && typeof (maybePromise as Promise<{ code?: string }>).then === 'function') {
            (maybePromise as Promise<{ code?: string }>)
              .then((res) => {
                if (res?.code) done(true, res.code);
              })
              .catch((err) => done(false, err));
          }
        } catch (err) {
          done(false, err);
        }
      });
    } catch (err) {
      done(false, err);
    }
  });
}
