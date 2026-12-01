// Each worker handles one OAuth operation. Keep only fixed stage names, HTTP
// status and allowlisted error codes. Native errors may include token bodies.
const labels = {
  en: { setup: 'initializing provider', method: 'selecting login method', browser: 'browser authorization and callback',
    device: 'requesting device code', poll: 'waiting for device authorization', exchange: 'exchanging authorization code', refresh: 'refreshing token',
    request: 'authorization request', network: 'network request failed', callback: 'browser authorization was declined or failed',
    invalid: 'unexpected authorization response', unavailable: 'device code login is unavailable; choose Browser login' },
  zh: { setup: '初始化服务商', method: '选择登录方式', browser: '浏览器授权和本机回调',
    device: '申请设备码', poll: '查询设备授权结果', exchange: '用授权码换取令牌', refresh: '刷新令牌',
    request: '授权请求', network: '网络请求失败', callback: '浏览器授权未通过',
    invalid: '授权服务返回了无法识别的响应', unavailable: '设备码登录不可用，请选择浏览器登录' },
};
const networkCodes = new Set(['SOCKS_AUTH', 'SOCKS_CONNECT', 'SOCKS_RESET', 'SOCKS_TIMEOUT', 'ECONNRESET', 'ECONNREFUSED',
  'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN']);
const tokenErrors = new Set(['invalid_grant', 'invalid_client', 'invalid_request', 'access_denied']);

function networkDetail(error, fallback) {
  for (let cause = error; cause; cause = cause.cause) {
    if (networkCodes.has(cause.code)) return cause.code;
    if (cause.code === 'UND_ERR_ABORTED') {
      const status = /^Proxy response \((\d{3})\)/.exec(cause.message);
      if (status) return `HTTP CONNECT ${status[1]}`;
    }
  }
  return fallback;
}

export function oauthDiagnostics(operation, language) {
  const words = labels[language] ?? labels.en;
  let stage = 'setup', status, network;
  return {
    setStage(value) { stage = value; },
    observe(fetch) {
      return async (input, init) => {
        const path = new URL(input?.url ?? input).pathname;
        stage = ({ '/api/accounts/deviceauth/usercode': 'device', '/api/accounts/deviceauth/token': 'poll',
          '/oauth/token': operation === 'refresh' ? 'refresh' : 'exchange' })[path] ?? 'request';
        status = undefined;
        network = undefined;
        try {
          const response = await fetch(input, init);
          status = response.status;
          return response;
        } catch (error) {
          network = networkDetail(error, words.network);
          throw error;
        }
      };
    },
    error(error) {
      const message = error instanceof Error ? error.message : '';
      // Pi recognizes this exact string to return to the provider picker.
      if (message === 'Login cancelled') return message;
      const details = [];
      if (Number.isInteger(status)) details.push(`HTTP ${status}`);
      if (network) details.push(network);
      if (stage === 'device' && status === 404) details.push(words.unavailable);
      else if (message.startsWith('OpenAI authorization failed:')) details.push(words.callback);
      else if (['State mismatch', 'Missing authorization code', 'Failed to extract accountId from token', 'Device flow timed out'].includes(message)) details.push(message);
      else if (error instanceof SyntaxError || status >= 200 && status < 300) details.push(words.invalid);
      else if ((stage === 'exchange' || stage === 'refresh') && status >= 400) {
        try {
          const body = JSON.parse(message.slice(message.indexOf('): ') + 3));
          const reason = typeof body?.error === 'string' ? body.error : body?.error?.code;
          if (tokenErrors.has(reason)) details.push(reason);
        } catch { /* HTML and freeform provider responses stay private. */ }
      }
      const title = language === 'zh' ? `Codex OAuth ${operation === 'refresh' ? '续期' : '登录'}失败` : `Codex OAuth ${operation} failed`;
      return `${title} (${[words[stage], ...details].join(', ')})`;
    },
  };
}
