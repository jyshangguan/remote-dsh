/**
 * DSH compatibility contract shared by the host gate and remote runtime.
 *
 * DSH evaluates engines.dsh with SemVer's includePrerelease option, so the
 * host gate must use the same interpretation. Keep SUPPORTED_DSH_RANGE in
 * sync with package.json's engines.dsh.
 */
import semver from 'semver'

/** SemVer range accepted by the host-side version gate. */
export const SUPPORTED_DSH_RANGE = '^0.3.0-rc.4'

/** Exact lowest supported release, used when the host reports no version. */
export const SUPPORTED_DSH = semver.minVersion(SUPPORTED_DSH_RANGE).version

const DSH_RANGE_OPTIONS = Object.freeze({ includePrerelease: true })

/**
 * Return the canonical SemVer string unchanged, including build metadata.
 * semver.valid() drops build metadata, so verify the parsed form by
 * reconstructing it. Reject leading "v", ranges and other non-canonical
 * spellings before a version enters a remote path or command. The strict
 * SemVer grammar only permits [0-9A-Za-z.-+] here.
 */
export function canonicalDshVersion(version) {
  if (typeof version !== 'string') return null
  const parsed = semver.parse(version)
  if (parsed === null) return null
  const canonical = parsed.version + (parsed.build.length === 0 ? '' : '+' + parsed.build.join('.'))
  return canonical === version ? version : null
}

/**
 * Return the release identity for remote selection (build metadata removed),
 * or null for a non-canonical SemVer string. npm's exact selectors ignore
 * build metadata, and the installed CLI may omit it from --version, so keeping
 * the suffix in a remote directory or install selector would cause false
 * mismatches. Prerelease identifiers are part of the release identity and are
 * retained. Callers must still validate the original full version.
 */
export function normalizeDshVersion(version) {
  const canonical = canonicalDshVersion(version)
  return canonical === null ? null : semver.parse(canonical).version
}

/** True when a canonical DSH version falls inside the supported range. */
export function isSupportedDshVersion(version) {
  const canonical = canonicalDshVersion(version)
  return canonical !== null && semver.satisfies(canonical, SUPPORTED_DSH_RANGE, DSH_RANGE_OPTIONS)
}
