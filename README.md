# MiOpIIk Agent for DeepSeek Harness

<img src="icon.svg" width="96" alt="MiOpIIk Agent icon">

**Version 0.3.3** (stable) · English · [简体中文](README.zh-CN.md)

MiOpIIk Agent (`miopiik-dsh`) brings background tasks and conversation memory to DeepSeek Harness (DSH) Web. Keep discussing an interface while an Operator checks existing project files in the background. The result comes back to the same conversation when it is relevant.

- **Mind** talks with you and brings relevant results back into the conversation.
- **Ink** keeps context, decisions, and open questions, and coordinates background trials and read-only checks.
- **Operator** works on a scoped contract and sends results or questions back to Ink.

The **MiOpIIk** conversation page shows Fishbone branches, the context in Seen, and the ledger in Stream. The **Ink** sidebar shows pending items and recent results. [MiOpIIk IUI](https://github.com/Chillizu/miopiik-iui) is a separate plugin for in-chat visuals.

## Install

Use Node.js 23.6 or later and a DSH Web profile. The tested DSH versions are `0.3.0-rc.1` (latest release, adaptation + live load test) and `0.2.2-rc.1` (runtime regression).

```sh
dsh plugin --profile <profile> add miopiik-dsh@0.3.3
```

Alternatively, download `miopiik-dsh-0.3.3.tgz` and `SHA256SUMS.txt` from the [GitHub release](https://github.com/Chillizu/miopiik/releases/tag/miopiik-agent-v0.3.3), run `sha256sum -c SHA256SUMS.txt`, and pass the tarball path to `dsh plugin --profile <profile> add`. In DSH Discover, enable custom plugin indexes and add the [MiOpIIk index](https://raw.githubusercontent.com/Chillizu/miopiik-iui/main/dsh-index.json).

Restart the DSH process serving the target profile after installing, upgrading, or running `dsh plugin --profile <profile> remove miopiik-dsh`. To roll back, install an earlier package version in the same profile.

## Configure

Open **Plugins → Installed → MiOpIIk** for live settings. You can change conversation compilation, the Operator model, the active loop cap, and the Operator timeout. See [configuration and storage](docs/IMPLEMENTATION.md#配置) for profile configuration.

Workspace ledgers live at `<workspace>/.dsh/miopiik/` by default. They store dialogue as plain text and persist through upgrades and uninstall. Outward changes made through the Agent's commit gate require confirmation. The host profile still governs native tools. See [compatibility and limitations](docs/SUPPORT-MATRIX.md).

## Develop

Run `npm test`, `npm run check`, `npm run build:check`, and `npm run icon:check`. To try a development checkout in an isolated profile, pass its absolute path to the `dsh plugin --profile <profile> add` command.

See the [design](SPEC.md), [implementation](docs/IMPLEMENTATION.md), [migration](docs/MIGRATION.md), and [release notes](docs/RELEASE-NOTES.md).

[MIT License](LICENSE)
