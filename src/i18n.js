import { execFileSync } from 'node:child_process';
import { win32 } from 'node:path';

function preferredDeviceLocale(platform, env, run) {
  const options = { encoding: 'utf8', timeout: 800, maxBuffer: 16_384, windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'], shell: false, killSignal: 'SIGKILL' };
  try {
    if (platform === 'darwin') {
      const output = run('/usr/bin/defaults', ['read', '-g', 'AppleLanguages'], options);
      return /^\s*\(\s*["']?([\w-]+)/.exec(output)?.[1];
    }
    if (platform === 'win32') {
      const powershell = win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const output = run(powershell, ['-NoProfile', '-NonInteractive', '-Command', '(Get-UICulture).Name'], options);
      return output.trim();
    }
  } catch { /* Headless hosts can lack platform preferences or the system utility. */ }
}

export function detectLanguage({ platform = process.platform, env = process.env, run = execFileSync,
  intlLocale = () => Intl.DateTimeFormat().resolvedOptions().locale } = {}) {
  const device = preferredDeviceLocale(platform, env, run);
  const locale = [device, env.LC_ALL, env.LC_MESSAGES, env.LANGUAGE?.split(':')[0], env.LANG]
    .find(value => value?.trim()) ?? intlLocale();
  return /^zh(?:$|[-_.@])/i.test(locale?.trim() ?? '') ? 'zh' : 'en';
}

let cachedLanguage;
export function deviceLanguage() {
  return cachedLanguage ??= detectLanguage();
}

const en = {
  title: 'Provider proxy', provider: 'Provider', none: 'None available', active: 'active model',
  sessionOnly: 'Pi network follows active model: off', sessionFollow: 'Pi network follows active model: on',
  chooseProvider: 'Select provider', bind: 'Change provider route', test: 'Test route',
  inherit: 'Inherit (Pi default)', direct: 'Direct (bypass proxy)', profile: 'Profile',
  codex: 'Codex uses SSE on managed routes.',
  codexAuto: 'Codex uses automatic transport when following the model route.',
  codexSse: 'Codex uses SSE when the model route is not followed.',
  profiles: 'Shared proxy profiles', add: 'Add profile', edit: 'Edit proxy', remove: 'Remove profile',
  name: 'New profile name', invalidName: 'Use a short label such as “office” (1–80 characters). URLs and reserved names are invalid.',
  secureInputUnavailable: 'Open /proxy in the Pi terminal to enter this value securely.',
  blockedRoute: 'Requests are blocked because the provider protocol changed. Restore the protocol and reload, or select Inherit to release the binding.',
  duplicate: 'A profile with that name already exists.',
  source: 'Proxy source', enter: 'Paste proxy URL', env: 'Choose environment variable',
  variable: 'Environment variable holding the full proxy URL', custom: 'Enter another variable name',
  enterVariable: 'Environment variable name', invalidVar: 'Use a variable name such as MY_PROXY.',
  proxyPrompt: 'Paste the full proxy URL. Credentials are saved locally in plain text.',
  invalidUrl: 'Enter an HTTP, HTTPS, SOCKS5 or SOCKS5H proxy address (host and optional port), or a reference such as $MY_PROXY.',
  affected: providers => `Changing this profile changes the route for ${providers}. Continue?`,
  inUse: providers => `Unbind this profile before removing it. Used by ${providers}.`,
  confirmRemove: name => `Remove the shared profile “${name}”?`,
  saved: 'Proxy settings saved.', stale: 'Settings changed while the menu was open. Review the current settings and retry.',
  diskChanged: 'Another session changed the proxy settings. Run /reload to read the current settings.',
  readFailed: 'Could not read proxy settings.', saveFailed: 'Could not apply and save proxy settings.',
  unavailable: 'Could not list supported providers.', probing: 'Testing route', probeFailed: 'Route test failed before an HTTP response was available.',
  reachable: 'Route reachable.', auth: 'Route reachable. The endpoint requires authentication or denied access.',
  proxyAuth: 'The proxy requires authentication. Endpoint connectivity is unverified.',
  httpError: 'Route reachable. The endpoint returned an HTTP error.',
  invalidConfig: 'Proxy configuration is invalid.', envMissing: 'The proxy environment variable is unset or empty.',
  unsupported: 'This provider does not support managed routes.', timeout: 'Route test timed out.',
  network: 'Could not connect. Check the route, endpoint and proxy settings.',
  configIO: 'Could not access the proxy settings file.', unknownProfile: 'The selected profile does not exist.',
  noEndpoint: 'No HTTP endpoint is available for this provider.', failed: 'Proxy operation failed.',
};

const zh = {
  title: '服务商代理', provider: '服务商', none: '无可用服务商', active: '当前模型',
  sessionOnly: 'Pi 网络跟随当前模型：关', sessionFollow: 'Pi 网络跟随当前模型：开',
  chooseProvider: '选择服务商', bind: '更改服务商路由', test: '测试路由',
  inherit: '继承（Pi 默认设置）', direct: '直连（绕过代理）', profile: '配置',
  codex: 'Codex 在指定路由时使用 SSE。',
  codexAuto: '跟随当前模型路由时，Codex 使用自动传输。',
  codexSse: '不跟随当前模型路由时，Codex 使用 SSE。',
  profiles: '共享代理配置', add: '添加配置', edit: '编辑代理', remove: '删除配置',
  name: '新配置名称', invalidName: '请输入 1 到 80 个字符的简称，例如“办公室”。名称不能包含网址，也不能使用保留名称。',
  secureInputUnavailable: '请在 Pi 终端打开 /proxy，以遮蔽方式输入。',
  blockedRoute: '服务商协议已变更，请求已拦截。可恢复原协议并执行 /reload，或选择“继承”解除绑定。',
  duplicate: '同名配置已存在。',
  source: '代理地址来源', enter: '粘贴代理地址', env: '选择环境变量',
  variable: '选择保存完整代理地址的环境变量', custom: '输入其他变量名',
  enterVariable: '环境变量名称', invalidVar: '请输入有效的变量名，例如 MY_PROXY。',
  proxyPrompt: '粘贴完整代理地址。内含的用户名和密码将以明文保存在本机。',
  invalidUrl: '请输入 HTTP、HTTPS、SOCKS5 或 SOCKS5H 代理地址（主机和可选端口），或输入 $MY_PROXY 这样的环境变量引用。',
  affected: providers => `修改此配置将更改以下服务商的路由：${providers}。是否继续？`,
  inUse: providers => `请先解除绑定再删除此配置。使用中的服务商：${providers}。`,
  confirmRemove: name => `删除共享配置“${name}”？`,
  saved: '代理设置已保存。', stale: '操作期间设置已发生变化，请检查当前设置后重试。',
  diskChanged: '其他会话更改了代理设置，请运行 /reload 重新读取设置。',
  readFailed: '无法读取代理设置。', saveFailed: '无法应用并保存代理设置。',
  unavailable: '无法获取支持的服务商。', probing: '正在测试路由', probeFailed: '路由测试失败，未收到 HTTP 响应。',
  reachable: '路由可达。', auth: '路由可达。目标服务要求身份验证或拒绝访问。',
  proxyAuth: '代理要求身份验证，尚未确认目标服务是否可达。',
  httpError: '路由可达。目标服务返回了 HTTP 错误。',
  invalidConfig: '代理配置无效。', envMissing: '代理环境变量未设置或为空。',
  unsupported: '此服务商不支持指定路由。', timeout: '路由测试超时。',
  network: '连接失败。请检查路由、目标服务和代理设置。',
  configIO: '无法访问代理配置文件。', unknownProfile: '所选配置不存在。',
  noEndpoint: '此服务商没有可用的 HTTP 测试地址。', failed: '代理操作失败。',
};

export function messages(language = deviceLanguage()) {
  return language === 'zh' ? zh : en;
}

// Only translate known codes. Exceptions and unknown codes can contain proxy credentials.
const errorKeys = new Map(Object.entries({
  CONFIG_INVALID: 'invalidConfig', CONFIG_IO: 'configIO', CONFIG_CHANGED: 'diskChanged', INVALID_NAME: 'invalidName',
  INVALID_URL: 'invalidUrl', UNKNOWN_PROVIDER: 'unsupported',
  UNKNOWN_PROFILE: 'unknownProfile', ENV_MISSING: 'envMissing', PROBE_FAILED: 'network',
  PROBE_TIMEOUT: 'timeout', NO_ENDPOINT: 'noEndpoint', STALE_BINDING: 'blockedRoute',
}));

export function localizeError(error, language = deviceLanguage(), fallback = 'failed') {
  return messages(language)[errorKeys.get(error?.code) ?? fallback];
}
