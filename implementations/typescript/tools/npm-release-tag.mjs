// Keep the historical Sofia wrapper available for local builds and replay.
export function isNpmReleasePackage(manifest) {
  return manifest.private !== true && manifest.name !== '@altopelago/aeon-wasm';
}

/** Pre-releases must not replace the stable npm default dist-tag. */
export function npmReleaseTag(version) {
  return version.split('+', 1)[0].includes('-') ? 'next' : 'latest';
}
