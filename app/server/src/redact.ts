/** Redact structured credentials and credential text before crossing the API/log boundary. */
export function redact(value: unknown, secrets: readonly string[] = []): any {
  if (typeof value === 'string') {
    let text = value;
    for (const secret of secrets.filter(Boolean)) text = text.replaceAll(secret, '[REDACTED]');
    return text.replace(/Bearer\s+[^\s"'<>]+/gi, 'Bearer [REDACTED]')
      .replace(/([?&](?:api[_-]?key|token|access_token)=)[^&\s]+/gi, '$1[REDACTED]')
      .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@');
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, secrets));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, val]) => [key,
    /^(api[_-]?key|authorization|password|secret|access[_-]?token|refresh[_-]?token)$/i.test(key) ? '[REDACTED]' : redact(val, secrets),
  ]));
  return value;
}

export function publicProviderConfig<T extends { apiKey?: string }>(config: T | undefined) {
  if (!config) return undefined;
  const { apiKey, ...rest } = config;
  return { ...rest, hasApiKey: Boolean(apiKey) };
}
