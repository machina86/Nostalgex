// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
import { BlockList, isIP } from 'node:net';

const privatePeers = new BlockList();
for (const [address, prefix] of [['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['127.0.0.0', 8]]) {
  privatePeers.addSubnet(address, prefix, 'ipv4');
}
privatePeers.addAddress('::1', 'ipv6');
privatePeers.addSubnet('fc00::', 7, 'ipv6');

// Context must come from the socket or a verified ingress adapter. Never pass
// client JSON or untrusted Forwarded/X-Forwarded-Proto values into this function.
// Private addresses need not share a subnet: routed VLANs are supported.
export function transportAllowed({ encrypted = false, allowLanHttp = false, remoteAddress = '' } = {}) {
  if (encrypted === true) return true;
  const family = isIP(remoteAddress);
  return allowLanHttp === true && family !== 0 && privatePeers.check(remoteAddress, family === 4 ? 'ipv4' : 'ipv6');
}

export const isProviderId = (value) => typeof value === 'string' && value.length > 0 && value.trim() === value && value.length <= 128 && !/[\x00-\x1f\x7f]/.test(value);

// Only a trusted provider-access verifier may construct this grant. A matching
// discovered server ID, client-supplied account ID, or admin approval alone is
// not evidence of provider/library access. No provider credentials belong here.
export function validateAccessGrant(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== 'libraryIds,principalId,providerKind,providerServerId'
      || !['plex', 'jellyfin', 'emby'].includes(value.providerKind)
      || !isProviderId(value.principalId) || !isProviderId(value.providerServerId)
      || !Array.isArray(value.libraryIds) || value.libraryIds.length === 0 || value.libraryIds.length > 128
      || ![...value.libraryIds].every(isProviderId) || new Set(value.libraryIds).size !== value.libraryIds.length) {
    throw new Error('Invalid verified access grant');
  }
  return Object.freeze({
    providerKind: value.providerKind, providerServerId: value.providerServerId,
    principalId: value.principalId, libraryIds: Object.freeze([...value.libraryIds]),
  });
}

// The HTTP adapter must authenticate the device first and obtain its stored
// grant, then identify each resource from server-owned metadata. This function
// is authorization policy, not authentication or output filtering.
export function allowsLibraryRead(grant, resource) {
  try {
    const scope = validateAccessGrant(grant);
    return !!resource && isProviderId(resource.libraryId)
      && resource.providerKind === scope.providerKind
      && resource.providerServerId === scope.providerServerId
      && resource.principalId === scope.principalId
      && scope.libraryIds.includes(resource.libraryId);
  } catch { return false; }
}
