// Copyright (c) 2024 Chad Mueller / Muell Haus Inc., MIT License.
// Trusted provider-independent adapter. Never construct actors from client JSON.
function rootLease(credentials, id) {
  return Object.freeze({ role: 'admin', id, binding: id, isCurrent() {
    try { return credentials.isAvailable() && credentials.isAdministratorId(id); } catch { return false; }
  } });
}
function sessionLease(credentials, sessions, capability, id) {
  return Object.freeze({ role: 'admin', id, binding: capability, isCurrent() {
    try {
      const actor = sessions.resolveAuthorization(capability);
      return actor?.role === 'admin' && actor.id === id && credentials.isAvailable() && credentials.isAdministratorId(id);
    } catch { return false; }
  } });
}

export function createAdministratorAuthorizer({ credentials, sessions, allowRootCredentials = sessions === undefined }) {
  if (!credentials || !['authenticate', 'isAvailable', 'isAdministratorId'].every((key) => typeof credentials[key] === 'function')
      || (sessions !== undefined && typeof sessions.resolveAuthorization !== 'function') || typeof allowRootCredentials !== 'boolean') {
    throw new Error('Invalid administrator authorization adapter');
  }
  return Object.freeze({
    authenticate(input) {
      try {
        if (!credentials.isAvailable()) return null;
        if (typeof input === 'string') {
          if (!allowRootCredentials) return null;
          const actor = credentials.authenticate(input);
          // No lease closure retains the bootstrap secret, only its generation.
          return actor?.role === 'admin' && credentials.isAdministratorId(actor.id) ? rootLease(credentials, actor.id) : null;
        }
        const actor = sessions?.resolveAuthorization(input);
        return actor?.role === 'admin' && credentials.isAdministratorId(actor.id) ? sessionLease(credentials, sessions, input, actor.id) : null;
      } catch { return null; }
    },
  });
}
