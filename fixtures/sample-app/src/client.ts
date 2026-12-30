import { fetchRaw, fetchJson } from 'acme-core/http';
import * as acme from 'acme-core';

export async function loadData<T>(url: string): Promise<{ raw: string; json: T }> {
  acme.legacyConnect(url);
  const raw = await fetchRaw(url);
  const json = await fetchJson<T>(url);
  return { raw, json };
}
