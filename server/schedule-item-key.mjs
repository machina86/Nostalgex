// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { isProviderId } from './access-policy.mjs';

export const sourcesKey = (...ids) => Buffer.from(JSON.stringify(ids)).toString('base64url');
export const scheduleItemKey = row => sourcesKey(row.providerServerId, row.libraryId, row.ratingKey);

export function parseScheduleItemKey(key) {
  if (typeof key !== 'string' || key.length > 2048) return null;
  try {
    const ids = JSON.parse(Buffer.from(key, 'base64url').toString('utf8'));
    if (!Array.isArray(ids) || ids.length !== 3 || !ids.every(isProviderId) || sourcesKey(...ids) !== key) return null;
    return { providerServerId: ids[0], libraryId: ids[1], ratingKey: ids[2] };
  } catch { return null; }
}
