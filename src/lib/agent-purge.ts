import type { SupabaseClient } from '@supabase/supabase-js';

// The monitoring view hides retired agents. Their keystores may include older
// private keys too, so check every fingerprint still used by this tenant.
// The three admin RPCs return metadata only. Never request resource configs.
export async function checkKeyDependencies(
  supabase: SupabaseClient,
  tenantId: string,
): Promise<string | null> {
  const unknown =
    'Could not verify all encryption dependencies. Check organization admin access and Settings > Agents.';
  try {
    const [keys, sources, accounts] = await Promise.all([
      supabase
        .rpc('get_tenant_encryption_keys', {}, { count: 'exact' })
        .select(
          'tenant_id,state,version,public_key_sha256,is_system_key,is_system_tenant,has_eligible_rotation_agent',
        ),
      supabase
        .rpc('get_datasource_encryption_summary', {}, { count: 'exact' })
        .select('fingerprint,datasource_count'),
      supabase
        .rpc('get_linked_account_encryption_summary', {}, { count: 'exact' })
        .select('fingerprint,active_linked_account_count'),
    ]);
    if (
      keys.error ||
      !Array.isArray(keys.data) ||
      keys.data.length === 0 ||
      keys.count !== keys.data.length ||
      sources.error ||
      !Array.isArray(sources.data) ||
      sources.count !== sources.data.length ||
      accounts.error ||
      !Array.isArray(accounts.data) ||
      accounts.count !== accounts.data.length
    )
      return unknown;

    const protectedKeys = new Set<string>();
    let currentPrivate: { version: number; fingerprint: string } | undefined;
    for (const key of keys.data) {
      if (
        key.is_system_tenant !== false ||
        typeof key.public_key_sha256 !== 'string' ||
        !key.public_key_sha256.trim()
      ) {
        return unknown;
      }
      if (key.is_system_key === true) {
        protectedKeys.add(key.public_key_sha256);
      } else if (key.is_system_key === false && key.tenant_id === tenantId) {
        if (
          !Number.isSafeInteger(key.version) ||
          !['active', 'inactive', 'deleted'].includes(key.state)
        )
          return unknown;
        if (key.state === 'active' && (!currentPrivate || key.version > currentPrivate.version)) {
          currentPrivate = { version: key.version, fingerprint: key.public_key_sha256 };
        }
        // The retiring agent is already deactivated. An eligible agent is
        // necessarily another approved, active peer with this exact key.
        if (key.has_eligible_rotation_agent === true) protectedKeys.add(key.public_key_sha256);
      } else return unknown;
    }
    // A private-only tenant can retain an active encryption target after the
    // last agent retires. New writes would still use the highest active version.
    if (currentPrivate && !protectedKeys.has(currentPrivate.fingerprint)) {
      return 'The current private encryption key has no eligible agent. Restore key coverage before purging.';
    }
    for (const row of [...sources.data, ...accounts.data]) {
      const count =
        'datasource_count' in row ? row.datasource_count : row.active_linked_account_count;
      if (!Number.isSafeInteger(count) || count < 0) return unknown;
      if (count > 0 && !protectedKeys.has(row.fingerprint)) {
        return 'A datasource or linked account still needs a key without a verified replacement. Review key migration in Settings > Agents.';
      }
    }
    return null;
  } catch {
    return unknown;
  }
}
