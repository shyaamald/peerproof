import {
  createClient,
  legacyConnect,
  formatToken,
  ping,
  type ClientOptions,
} from 'acme-core';

export async function boot(url: string, token: string): Promise<boolean> {
  const opts: ClientOptions = { timeout: 5000, retries: 2 };
  const client = await createClient(url, opts);
  legacyConnect(url);
  const formatted = formatToken(token);
  client.close();
  return ping(formatted);
}
