# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
semantic versioning for package releases.

## [0.6.3] - 2026-11-29

### Fixed

- Add a minimal DSM UI app registration (`ui/config`, `ui/index.conf`,
  `ui/dshd.js`) so Package Center can resolve `SYNO.SDS.Dshd.Application` and
  expose the app entry/Open button.

## [0.6.2] - 2026-11-29

### Fixed

- Add `adminurl="/dshd/"` and the default DSM web entry so Package Center shows
  an Open button even when the DSM UI launcher is not registered.

## [0.6.1] - 2026-11-29

### Added

- Register `SYNO.SDS.Dshd.Application` as a DSM app entry and expose the
  official-style URL `/?launchApp=SYNO.SDS.Dshd.Application` with a fallback
  redirect to `/dshd/`.
- Include `conf/applauncher` in the package.

## [0.6.0] - 2026-11-29

### Added

- DSM-origin mode: DSM nginx serves `/dshd/` through the `web-config` worker,
  so the UI uses the DSM HTTPS origin and shares DSM login state.
- `dsmuidir` desktop/Package Center launcher; no `adminport`.
- Loopback-only gateway (`127.0.0.1:3081`) and dsh (`127.0.0.1:3082`).
- Automatic public URL discovery from the DSM hostname and HTTPS port.

### Changed

- The normal install wizard only asks for dsh home and workspace.
- Removed public port, public URL, and trusted-host prompts from normal mode.
- `lan` mode is migrated to `dsm`; legacy 3081 dsh config is moved to 3082.
- Removed the public port registration resource.

### Fixed

- SSO can now receive DSM Secure cookies because the browser stays on the DSM
  HTTPS origin.

### Known limitations

- `web-config` nginx integration requires DSM 7.2+ and must be validated on a
  real DSM; the 0.6.0 package is not yet released.

## [0.5.3] - 2026-11-29

### Added

- DSM single sign-on: the gateway reuses the browser's existing DSM `id`
  cookie and `SynoToken`, validates the session with
  `SYNO.Core.Desktop.Timeout/check`, and enters dsh without a second login.
- The password form remains as a fallback when DSM's Secure cookie is not
  available (for example, gateway served over plain HTTP).

### Known limitations

- A DSM `Secure` session cookie is not sent to an HTTP gateway. Use HTTPS
  (DSM reverse proxy or TLS termination) for full SSO.

## [0.5.2] - 2026-11-29

### Fixed

- Clear the legacy `DSM_API_URL=http://127.0.0.1:5000` value on upgrade so
  auto-discovery can run.
- Discover custom DSM HTTP/HTTPS ports from the DSM web-root redirect page on
  ports 80/443, in addition to `/etc/synoinfo.conf`.
- Try both HTTP and HTTPS root discovery endpoints.

## [0.5.1] - 2026-11-29

### Fixed

- Use `/webapi/entry.cgi` for DSM 7 account login instead of assuming
  `/webapi/auth.cgi`.
- Do not silently fall through to `https://127.0.0.1:5001`; the DSM WebAPI
  endpoint is configurable with `DSM_API_URL`, `DSM_API_FALLBACK_URL`, and
  `DSM_HOST` for custom DSM ports or a gateway outside the NAS.
- Fail a fresh install early when the requested gateway/internal ports are
  already occupied.
- Auto-discover DSM HTTP/HTTPS ports from `/etc/synoinfo.conf` and the local
  host interfaces when `DSM_API_URL` is empty; explicit configuration still wins.
  Request Host headers are never used as a credential target.

## [0.5.0] - 2026-11-29

### Added

- Normal-user LAN mode: a small DSM-authenticated gateway on `0.0.0.0:3080`.
  Users open `http://NAS_IP:3080/`, sign in with their DSM account (including
  optional 2FA), and never copy a token.
- `Package Center → Open` support through `adminport="3080"` in `INFO`.
- Gateway HTTP/WebSocket proxy keeps dsh on `127.0.0.1:3081` and injects the
  dsh token server-side.
- `DSHD_ACCESS_MODE=lan|local`; `local` preserves the original token-only,
  loopback-only behavior.
- Install wizard option for access mode; gateway secret and logs under the
  package var directory.
- Gateway login rate limiting and private-network-only access by default.

### Changed

- dsh internal port is `3081` in LAN mode; the public gateway port is `3080`.
- The package version is now 0.5.0; existing 0.4 data and workspace directories
  are preserved.

### Known limitations

- DSM account login uses the DSM WebAPI on `http://127.0.0.1:5000` (with an
  HTTPS 5001 fallback); real-DSM acceptance is still required.
- LAN mode uses HTTP on the local network. Use a DSM HTTPS reverse proxy for
  remote access.

## [0.4.0] - 2026-11-10

### Added

- Native DSM 7.2 package (`spk-native/`): bundled Node 24 + `@deepseek-ai/dsh`
  runtime, no Docker or Container Manager dependency.
- x86_64 and armv8 build targets.
- Package Center install wizard for dsh home, workspace, port, public URL, and
  trusted host.
- `dshd` CLI with `status`, `token`, `logs`, `doctor`, `restart`, `config`, and
  `version`.
- Default-workspace fix using a `workspace-controller.documentsDirectory` overlay
  and a stable symlink.
- Native runtime `TMPDIR=/dev/shm/dshd` workaround for DSM's `mmap(PROT_EXEC)`
  restrictions.
- Subpath reverse-proxy guidance (`location ^~`) and WebSocket verification.
- GitHub release, contribution, security, and CI materials.
- Hyperframes + three.js promotional video project.

### Changed

- Recommended package is now the native implementation. The Docker package is
  retained as `spk/` for legacy/historical use.
- Documentation is written in English.

### Fixed

- `--patch` must follow the `web` profile command; ordering now matches the dsh
  launcher contract.
- Workspace overlay is mode `0644` so the package user can read it even when the
  package was started by root during an upgrade.
- Stale root-owned runtime files no longer block a package-user start.
- Reboot auto-start is verified on VirtualDSM.

### Known limitations

- Real DSM hardware and ARM DSM boot are not yet verified.
- A real model chat turn requires a DeepSeek API key and was not part of acceptance.
- The final Apply click in the Package Center wizard was not completed on QEMU TCG;
  installation was completed with `synopkg install`.
- Community SPKs are unsigned.

## [0.3.0] - 2026-11-09

### Added

- DSM 7 SPK using Container Manager's `docker-project` worker.
- Token extraction, port registration, reverse-proxy guidance, and lifecycle
  scripts.
- VirtualDSM UI/worker investigation and evidence.

### Known limitations

- Container Manager worker install/upgrade is unreliable on VirtualDSM without
  KVM; see `docs/testing.md`.

## [0.2.0] - 2026-11-08

### Added

- Initial SPK shell, icon generation, Docker Compose packaging, and local checks.
