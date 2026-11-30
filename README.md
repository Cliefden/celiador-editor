# Celiador

Celiador turns GitHub issues into pull requests. Label an issue `celiador` and an agent runs it in its own git worktree on your Mac, comments on the issue, and opens a pull request that closes it; you review and merge from your phone or from the editor's Agents view. That loop is the product. This repository is the **Celiador editor**, the nicest runner for it: a **direct hard fork of [Visual Studio Code](https://github.com/microsoft/vscode)** (the `Code - OSS` source) with the agent (`celiador-ai`) and the Agents view built in. The same loop runs in stock VS Code and Cursor through the [Celiador Remote](https://github.com/Cliefden/celiador-remote) extension, and cloud runs are in progress. See [`ECOSYSTEM.md`](ECOSYSTEM.md) for how the pieces fit.

- **Base:** `microsoft/vscode` — tracked via the `upstream` git remote (see [Staying current](#staying-current)). We fork the source and edit it directly, the way Cursor does, rather than layering an extension on a stock install.
- **Backend:** the editor talks to the Celiador daemon (`celiador.ai`), which lives in the separate [`daemon`](https://github.com/Cliefden/daemon) repo: task queue, relay to the phone, agent proxy. Sign-in is unified Supabase auth; the daemon holds the shared LLM key.
- **Extensions marketplace:** [Open VSX](https://open-vsx.org) (not the Microsoft Marketplace).

> This repo *is* the editor. The previous VSCodium build-orchestrator approach (`celiador-editor-legacy`) is retired to reference-only — a hard fork lets us edit editor core directly instead of maintaining a patch stack.

## Requirements (macOS, Apple Silicon)

| Tool | Version / note |
|------|----------------|
| Node | **24.22.1** (matches vscode's `.nvmrc`) — via [`fnm`](https://github.com/Schniz/fnm): `fnm exec --using 24.22.1 <cmd>` |
| pnpm | the version `packageManager` in `package.json` pins (12.x); `corepack pnpm` picks it. Never install with npm. |
| Xcode | `DEVELOPER_DIR=/Applications/Xcode-beta.app/Contents/Developer` is **required** for native-module (`node-gyp`) builds |
| jq | any recent version |

## Build

```sh
# 1. install dependencies (native modules build here — hence DEVELOPER_DIR)
DEVELOPER_DIR=/Applications/Xcode-beta.app/Contents/Developer \
  fnm exec --using 24.22.1 corepack pnpm install

# 2. package the desktop app
DEVELOPER_DIR=/Applications/Xcode-beta.app/Contents/Developer \
  fnm exec --using 24.22.1 corepack pnpm run gulp vscode-darwin-arm64-min
```

The packaged app is written **one level up** from this repo (vscode's `buildRoot` is the parent dir):

```
../VSCode-darwin-arm64/Celiador.app
```

### Sign it (local runs)

The build does not code-sign. Sign with a **stable named identity** — never ad-hoc (`codesign -s -`), or macOS re-prompts for the "Celiador Safe Storage" keychain item on every launch:

```sh
codesign --force --deep --sign "Apple Development: <your identity>" \
  ../VSCode-darwin-arm64/Celiador.app
```

On first launch, approve the "Celiador Safe Storage" keychain prompt once ("Always Allow"); it then persists across rebuilds.

## CI builds (macOS, Windows, Linux)

[`.github/workflows/celiador-build.yml`](.github/workflows/celiador-build.yml) builds all three platforms on every push to `main`, on pull requests that touch the build, packaging or branding, and on demand (Actions → Celiador Build → Run workflow). Packages are uploaded as workflow artifacts:

| Platform | Runner | Output |
|----------|--------|--------|
| macOS arm64 | `macos-15` | `.dmg`, `.zip` |
| Windows x64 | `windows-2022` | user installer, system installer, `.zip` |
| Linux x64 | `ubuntu-24.04` | `.deb`, `.rpm`, `.tar.gz` |

Pushing a `v*` tag (e.g. `v0.1.0`) also attaches everything to a **draft** GitHub release.

Signed, published releases (what celiador.ai and the built-in updater serve) come from separate workflows, one per platform; [`docs/RELEASING.md`](docs/RELEASING.md) has the details and [`CHANNELS.md`](CHANNELS.md) the dev/test/prod channels:

| Platform | Workflow | Runner | Published |
|----------|----------|--------|-----------|
| macOS arm64 | [`release-macos.yml`](.github/workflows/release-macos.yml) | self-hosted Mac | notarized `.dmg` + update `.zip` |
| Linux x64 | [`release-linux.yml`](.github/workflows/release-linux.yml) | `ubuntu-24.04`, published from the Mac | `.tar.gz`, `.deb`, `.rpm` (unsigned) |
| Windows x64 (+ arm64 on request) | [`release-windows.yml`](.github/workflows/release-windows.yml) | `windows-2022`, published from the Mac | user setup `.exe` (the in-place update payload) + `.zip`, Authenticode-signed when the signing secrets are set |

macOS signing: add the repository secrets `MACOS_CERTIFICATE` (base64 of a `.p12` export), `MACOS_CERTIFICATE_PASSWORD` and `MACOS_SIGNING_IDENTITY` to sign with your named identity. Without them the app is signed ad-hoc, and downloaded copies need `xattr -dr com.apple.quarantine Celiador.app` before first launch. Windows builds from this workflow are unsigned, so SmartScreen warns on install; `release-windows.yml` signs (docs/RELEASING.md § Windows).

## Layout

- `extensions/celiador-ai/` — the built-in AI extension (chat + agent, wired to the daemon). A normal source extension; the vscode build packages its compiled `out/`.
- `product.json` — Celiador branding (`ai.celiador.editor`, `celiador://` URL protocol, `.celiador` data dir), Open VSX gallery config.
- `resources/darwin/code.icns` — the Celiador app icon.

## Customizations vs upstream

Kept intentionally small so upstream merges stay cheap. Beyond branding + the bundled extension:

- **Open VSX** as the extension gallery, with signature verification relaxed so Open VSX extensions install.
- **Issue reporter** points at this repo instead of `microsoft/vscode`.
- **Onboarding walkthrough** replaced by a Celiador one (sign in → bring settings from Cursor or VS Code → ask the agent → Agents window → theme), opened on first launch (`workbench.welcomePage.experimentalOnboarding` defaults to off here).

Deferred (larger, done as focused follow-ups): removing the built-in Copilot subsystem, custom UI font, stripping residual Microsoft branding strings.

## Staying current

`upstream` points at `microsoft/vscode`. To pull a newer release:

```sh
git fetch upstream --tags
git merge <tag>        # e.g. 1.139.0
```

Keep core edits minimal and localized so these merges stay low-conflict.

## License

The upstream Code - OSS code is MIT (Microsoft) — see [`LICENSE.txt`](LICENSE.txt) and [`ThirdPartyNotices.txt`](ThirdPartyNotices.txt). Celiador's own changes and additions (the `celiador-ai` extension, the agent task runner, the phone relay, the daemon transport, branding, build scripts) are Apache-2.0 — see [`LICENSE-CELIADOR.txt`](LICENSE-CELIADOR.txt) and [`NOTICE`](NOTICE). The Celiador name and logo, the signing identity, update feed and telemetry identifiers are not licensed; build and redistribute the editor, but under your own name. Celiador is an independent fork and is not affiliated with or endorsed by Microsoft.
