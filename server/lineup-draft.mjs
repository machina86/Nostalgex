// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Browser selections are input for provider consent, never evidence of access.
import { isProviderId } from './access-policy.mjs';

export class LineupDraftError extends Error {
  constructor(code = 'invalid_lineup_draft', status = 400) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

function requireDraft(condition) {
  if (!condition) throw new LineupDraftError();
}
const record = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const fields = (value, keys) => record(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.hasOwn(value, key));
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 128 &&
  value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);

function list(value, max, min = 0) {
  requireDraft(Array.isArray(value) && value.length >= min && value.length <= max);
  return Array.from(value);
}

function uniqueIds(value, max, test, min = 0) {
  const ids = list(value, max, min);
  requireDraft(ids.every(test) && new Set(ids).size === ids.length);
  return ids;
}

function copyRange(value, integer) {
  requireDraft(record(value) && Object.entries(value).every(([key, bound]) =>
    (key === 'min' || key === 'max') && Number.isFinite(bound) && bound >= 0 &&
    (!integer || Number.isSafeInteger(bound))));
  const { min, max } = value;
  requireDraft(min === undefined || max === undefined || min <= max);
  return { ...value };
}

function copyRules(value) {
  requireDraft(record(value));
  const rules = {};
  for (const [key, option] of Object.entries(value)) {
    switch (key) {
      case 'watchedOnly':
      case 'unwatchedOnly':
        requireDraft(typeof option === 'boolean');
        rules[key] = option;
        break;
      case 'type':
        requireDraft(option === 'movie' || option === 'episode');
        rules.type = option;
        break;
      case 'genres':
        requireDraft(fields(option, ['include']));
        rules.genres = { include: uniqueIds(option.include, 128, text) };
        break;
      case 'yearRange':
      case 'durationRange':
        rules[key] = copyRange(option, key === 'yearRange');
        break;
      default:
        throw new LineupDraftError();
    }
  }
  return rules;
}

function copySchedule(value) {
  requireDraft(fields(value, ['timezone', 'episodeOrder', 'watershed']) &&
    text(value.timezone) && /^[A-Za-z][A-Za-z0-9_+/-]*$/.test(value.timezone) &&
    ['classic', 'shuffle'].includes(value.episodeOrder) && typeof value.watershed === 'boolean');
  let timezone;
  try { timezone = new Intl.DateTimeFormat('en', { timeZone: value.timezone }).resolvedOptions().timeZone; }
  catch { throw new LineupDraftError(); }
  return { timezone, episodeOrder: value.episodeOrder, watershed: value.watershed };
}

export function createLineupDraftValidator({ catalog, providerKind }) {
  if (!positiveInteger(catalog?.version) || !Array.isArray(catalog.channels) || !catalog.channels.length ||
      !Array.isArray(catalog.bundles)) throw new Error('Invalid lineup catalog');
  const version = catalog.version;
  const stockNumbers = new Map(catalog.channels.map(channel => [channel.id, channel.number ?? channel.id]));
  const bundles = new Map(catalog.bundles.map(bundle => [bundle.id, [...bundle.channelIDs]]));
  if (stockNumbers.size !== catalog.channels.length || bundles.size !== catalog.bundles.length ||
      [...stockNumbers].some(([id, number]) => !positiveInteger(id) || !positiveInteger(number)) ||
      [...bundles].some(([id, channels]) => !text(id) || channels.some(channel => !stockNumbers.has(channel)))) {
    throw new Error('Invalid lineup catalog');
  }

  return function validateLineupDraft(value) {
    requireDraft(fields(value, ['schemaVersion', 'providerKind', 'sources', 'lineup']));
    if (value.schemaVersion !== 1) throw new LineupDraftError('lineup_schema_mismatch', 409);
    requireDraft(value.providerKind === providerKind);
    const sourceIds = new Set();
    const sources = list(value.sources, 32, 1).map(source => {
      requireDraft(fields(source, ['providerServerId', 'libraryIds']) &&
        isProviderId(source.providerServerId) && !sourceIds.has(source.providerServerId));
      sourceIds.add(source.providerServerId);
      return { providerServerId: source.providerServerId, libraryIds: uniqueIds(source.libraryIds, 128, isProviderId, 1) };
    });

    const policy = value.lineup;
    requireDraft(fields(policy, ['catalogVersion', 'channels', 'enabledBundleIds', 'enabledFranchiseIds',
      'disabledFranchiseIds', 'collections', 'schedule']));
    if (policy.catalogVersion !== version) throw new LineupDraftError('lineup_catalog_mismatch', 409);
    const enabledBundleIds = uniqueIds(policy.enabledBundleIds, bundles.size, id => bundles.has(id)).sort();
    const packagedStock = new Set(enabledBundleIds.flatMap(id => bundles.get(id)));
    const ids = new Set(), numbers = new Set();
    const channels = list(policy.channels, 512).map(channel => {
      requireDraft(record(channel) && positiveInteger(channel.id) && !ids.has(channel.id) &&
        typeof channel.stock === 'boolean' && typeof channel.enabled === 'boolean');
      const { id, enabled, stock } = channel;
      ids.add(id);
      const number = stock ? stockNumbers.get(id) : channel.number;
      requireDraft(positiveInteger(number) && !numbers.has(number));
      numbers.add(number);
      if (stock) {
        requireDraft(fields(channel, ['id', 'enabled', 'stock']) && packagedStock.has(id));
        return { id, enabled, stock };
      }
      requireDraft(fields(channel, ['id', 'enabled', 'stock', 'number', 'name', 'colorHex', 'category', 'minItems', 'rules']) &&
        !stockNumbers.has(id) && text(channel.name) && text(channel.category) && positiveInteger(channel.minItems) &&
        typeof channel.colorHex === 'string' && /^#[0-9a-f]{3,8}$/i.test(channel.colorHex));
      const { name, colorHex, category, minItems } = channel;
      return { id, enabled, stock, number, name, colorHex, category, minItems, rules: copyRules(channel.rules) };
    });

    const enabledFranchiseIds = uniqueIds(policy.enabledFranchiseIds, 512, text).sort();
    const disabledFranchiseIds = uniqueIds(policy.disabledFranchiseIds, 512, text).sort();
    const disabled = new Set(disabledFranchiseIds);
    requireDraft(enabledFranchiseIds.every(id => !disabled.has(id)));
    const collectionsBySource = new Map(sources.map(source => [source.providerServerId, new Set()]));
    const collections = list(policy.collections, 512).map(collection => {
      requireDraft(fields(collection, ['providerServerId', 'collectionId']));
      const { providerServerId, collectionId } = collection;
      const seen = collectionsBySource.get(providerServerId);
      requireDraft(seen && isProviderId(collectionId) && !seen.has(collectionId));
      seen.add(collectionId);
      return { providerServerId, collectionId };
    });
    return {
      schemaVersion: 1, providerKind, sources,
      lineup: { catalogVersion: version, channels, enabledBundleIds, enabledFranchiseIds, disabledFranchiseIds,
        collections, schedule: copySchedule(policy.schedule) },
    };
  };
}
