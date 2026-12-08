/**
 * `opencode serve` protects its API with HTTP Basic auth when
 * OPENCODE_SERVER_PASSWORD is set (fixed user `opencode`). Bearer is rejected
 * with 401 on every version we have checked (1.18.15, 2.4.5, 2.4.6).
 */
export const OPENCODE_USERNAME = 'opencode'

export function openCodeAuthHeaders(passwordEnv?: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const password = passwordEnv ? env[passwordEnv] : undefined
  if (!password) return {}
  return { Authorization: `Basic ${Buffer.from(`${OPENCODE_USERNAME}:${password}`).toString('base64')}` }
}
