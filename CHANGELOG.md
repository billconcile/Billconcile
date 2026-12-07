# Changelog

Changes that matter to someone using Billconcile: the CLI, the packages, the report format and the hub. Versions
follow [semantic versioning](https://semver.org/); before 1.0, a minor version may change behaviour.

## Unreleased

### Changed

- **Hub: sessions and sign-in links have new prefixes** (`bcs_`, `bcl_`). Everyone is signed out once when a hub is
  upgraded, and sign-in links sent before the upgrade no longer work.
- **Hub: the Enterprise Edition (`apps/hub/src/ee/`, single sign-on and directory sync) is loaded only when
  `HUB_WORKOS_*` is set.** A hub without those variables runs MIT code only.
- Hub: an unhandled error is logged with its message (addresses and URLs removed) and where it was thrown, not only
  its name.
- Hub: configuration problems are all reported at start, not one per attempt.

## 0.1.0

First version: the `billconcile` CLI (`run`, `record`, `assure`, `scan`, `ledger`, `stripe`), the engine and provider
adapters as `@billconcile/*` packages, the GitHub Action, the MCP server and the hub.
