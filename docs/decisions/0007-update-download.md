# 0007 In-app updates download and verify the installer

**Status:** Accepted. Recorded 2026-12-13.

## Context

Updating meant leaving the app: run `brew upgrade` or download the new installer from GitHub by hand. Tauri's built-in updater replaces the app in place, but it needs a separate signing key pair, a secret in CI, an extra `latest.json` file per release, and it cannot update the `.deb` and `.rpm` packages. Releases already publish `SHA256SUMS` and a build provenance attestation for every file.

## Decision

When an update is available and the user clicks **Download and install**, the app downloads this platform's installer (`.dmg` on macOS, the setup `.exe` on Windows, the `.AppImage` on Linux) from the release in `iamgpavan/vaaradhi-releases`. It checks the file against that release's `SHA256SUMS`, saves it to Downloads and opens it. The user clicks through the installer as with a manual download. Nothing is installed silently, and nothing is downloaded without the click.

- The download runs in the Rust back end: HTTPS with verified TLS, `User-Agent: Vaaradhi`, redirects followed only to `github.com`, `objects.githubusercontent.com` and `release-assets.githubusercontent.com`, a 400 MB cap and a 30-second stall timeout. The webview's CSP and permissions do not change.
- Only versions newer than the running build are accepted. A file that does not match its checksum is deleted.
- Copies installed by a package manager keep showing its command: Homebrew on macOS, and on Linux anything that is not an AppImage.

## Consequences

- No new signing keys or CI secrets. The checksum proves the file is the one the release workflow uploaded; `gh attestation verify` remains the way to prove who built it.
- An attacker who controls the release could publish a matching checksum. That is the same trust as downloading by hand, and signed, notarised builds are still to come.
- Updates are not seamless: the user quits the app and runs the installer. Moving to Tauri's updater later would need a new record.
