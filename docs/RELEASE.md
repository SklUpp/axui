# Releasing

## Signing key

Debug builds (and `release` builds in this repo) are signed with a **stable,
non-secret** debug key committed at `android/keystore/axui-debug.jks`.

Why a committed debug key:

- The Android debug key that Gradle generates on demand differs per machine/CI
  runner. Every CI run produced a differently signed APK, so an update refused
  to install over the previous build (`INSTALL_FAILED_UPDATE_INCOMPATIBLE`).
- A fixed key keeps the certificate stable, so `adb install -r` / `ax install`
  works across CI runs and local builds.

Debug keys are **public by design**: the password is embedded in the build
config, and the certificate is self-signed with no identity guarantees. It only
proves "same signing identity", not authorship. **Never** use this key, or this
keystore, to sign a production or distributed release. Shipping a stable public
key as the release identity would let anyone forge an upgrade for installed
users. When real distribution starts, add a private release keystore via CI
secrets and a separate `release` signingConfig.

### Key parameters

| Field | Value |
|---|---|
| Keystore | `android/keystore/axui-debug.jks` (PKCS12) |
| Alias | `axui-debug` |
| Algorithm | RSA 2048, SHA384withRSA self-signed |
| Validity | 10000 days |
| storePassword / keyPassword | `axui-debug` |
| SHA-256 fingerprint | `D0:AE:18:1F:96:13:83:89:B7:20:F9:E9:7F:78:26:21:BC:40:6F:76:1C:AC:87:74:87:DD:9F:8C:AE:82:24:6F` |

### Regenerating the key

Regenerating changes the certificate, which breaks upgrades over existing
installs (see the one-time uninstall below). Only do it if the keystore is lost
or compromised:

```sh
keytool -genkeypair \
  -keystore android/keystore/axui-debug.jks \
  -storetype PKCS12 -storepass axui-debug -keypass axui-debug \
  -alias axui-debug -keyalg RSA -keysize 2048 -validity 10000 \
  -dname "CN=axui debug, OU=axui, O=axui, L=NA, ST=NA, C=NA"
```

Verify and read the fingerprint (not a secret):

```sh
keytool -list -v -keystore android/keystore/axui-debug.jks \
  -storepass axui-debug -alias axui-debug
```

### One-time uninstall when switching keys

Builds signed with an older, ephemeral debug key cannot be updated in place.
Uninstall once, then install the new build:

```sh
adb uninstall dev.axui.bridge   # or: ax ... uninstall
adb install app-debug.apk
```

Uninstalling removes app data. Do it once; subsequent updates signed with
`axui-debug` install over each other.

## Cutting a release

1. Set the same version in `package.json` and `versionCode`/`versionName` in
   `android/app/build.gradle`. The release workflow fails if the tag does not
   equal `v$(package.json version)`.
2. Tag and push:

   ```sh
   git tag vX.Y.Z
   git push origin vX.Y.Z
   ```

3. `.github/workflows/release.yml` verifies Bun, runs `bun run typecheck`,
   `bun test`, the CLI e2e, and `scripts/package-smoke.sh`, packs the npm
   tarball with `bun pm pack`, builds the APKs with the same Gradle steps as CI,
   verifies the signature of both APKs, then installs the release APK and runs
   the emulator e2e on the debug APK before publishing the GitHub release. A
   failed emulator gate blocks the release. It does **not** publish to npm.

### Artifacts

- `axui-X.Y.Z.tgz` — npm tarball installed by `scripts/install.sh`
  (`bun install -g`).
- `axbridge-release.apk` — the release build (minified, `shrinkResources`),
  universal for all ABIs; this is what `scripts/install.sh` and `docs/INSTALL.md`
  use.
- `axbridge-debug.apk` — debug build of the same app, kept for emulator e2e and
  existing debug/`adb install -r` workflows.
- `SHA256SUMS` — sha256 of all three files.

### Verifying a downloaded release

```sh
# all assets downloaded (tgz + both APKs):
sha256sum -c SHA256SUMS
# or verify only what you downloaded (portable; --ignore-missing is GNU-only):
grep -E 'axui-.*tgz|axbridge-(release|debug)\.apk' SHA256SUMS | sha256sum -c
# or compare manually:
sha256sum axui-X.Y.Z.tgz axbridge-release.apk axbridge-debug.apk

# both certificates must match the fingerprint above:
apksigner verify --print-certs axbridge-release.apk
apksigner verify --print-certs axbridge-debug.apk
# Android SDK build-tools: $ANDROID_HOME/build-tools/34.0.0/apksigner
```
