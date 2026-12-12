// Node trusts only its bundled CA list, so a proxy or accelerator whose root certificate lives in
// the OS store (common on Windows) breaks every HTTPS request with UNABLE_TO_VERIFY_LEAF_SIGNATURE.
// Where the runtime can do it (Node 22.19+/24.5+), add the OS roots to the defaults instead of
// replacing them; older runtimes keep the bundled list, as before.
import tls from 'node:tls';

export function trustSystemCerts(api = tls) {
  if (typeof api.setDefaultCACertificates !== 'function' || typeof api.getCACertificates !== 'function') return false;
  try {
    const system = api.getCACertificates('system');
    if (!system.length) return false;
    api.setDefaultCACertificates([...new Set([...api.getCACertificates('default'), ...system])]);
    return true;
  } catch { return false; }
}
