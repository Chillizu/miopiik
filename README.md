# MiOpIIk Agent for DeepSeek Harness

<img src="icon.svg" width="96" alt="MiOpIIk Agent icon">

**Version 0.5.0** (stable) · English · [简体中文](README.zh-CN.md)

MiOpIIk Agent (`miopiik-dsh`) brings background tasks and conversation memory to DeepSeek Harness (DSH) Web. Keep discussing an interface while an Operator checks existing project files in the background. The result comes back to the same conversation when it is relevant.

- **Mind** talks with you and brings relevant results back into the conversation.
- **Ink** keeps context, decisions, and open questions, and coordinates background trials and read-only checks.
- **Operator** works on a scoped contract and sends results or questions back to Ink.

Open the **MiOpIIk** conversation page to see the Ink workbench. Check what is running, where the evidence came from and what remains uncertain. Change course in chat. Fishbone, Seen and Stream remain available for diagnostics. [MiOpIIk IUI](https://github.com/Chillizu/miopiik-iui) is a separate plugin for in-chat visuals.

## Try a change of direction

> Have the background worker check exhibit permissions in list.txt, read-only. Let's pick a title first.

> One change. Only consider digital tickets. Leave all files untouched.

Ask which conclusions the source supports when you return. The model may miss a correction or start a check late. Review the evidence and task receipts before consequential decisions.

## Install

Use Node.js 23.6 or later and DSH Web. This release was tested with DSH 0.3.0-rc.2.

```sh
dsh plugin --profile <profile> add miopiik-dsh@0.5.0
```

Alternatively, download `miopiik-dsh-0.5.0.tgz` and `SHA256SUMS.txt` from the [GitHub release](https://github.com/Chillizu/miopiik/releases/tag/miopiik-agent-v0.5.0), run `sha256sum -c SHA256SUMS.txt`, and pass the tarball path to `dsh plugin --profile <profile> add`. In DSH Discover, enable custom plugin indexes and add the [MiOpIIk index](https://raw.githubusercontent.com/Chillizu/miopiik-iui/main/dsh-index.json).

Restart the DSH process serving the target profile after installing, upgrading, or running `dsh plugin --profile <profile> remove miopiik-dsh`. To roll back, install an earlier package version in the same profile.

## Configure

Open **Plugins → Installed → MiOpIIk** for live settings. You can change conversation compilation, the Operator model, the active loop cap, and the Operator timeout. See [configuration and storage](docs/IMPLEMENTATION.md#配置) for profile configuration.

Workspace ledgers live at `<workspace>/.dsh/miopiik/` by default. They store dialogue as plain text and persist through upgrades and uninstall. Outward changes made through the Agent's commit gate require confirmation. The host profile still governs native tools. See [compatibility and limitations](docs/SUPPORT-MATRIX.md).

## Develop

Run `npm test`, `npm run check`, `npm run build:check`, and `npm run icon:check`. To try a development checkout in an isolated profile, pass its absolute path to the `dsh plugin --profile <profile> add` command.

See the [design](SPEC.md), [implementation](docs/IMPLEMENTATION.md), [migration](docs/MIGRATION.md), and [release notes](docs/RELEASE-NOTES.md).

[MIT License](LICENSE)
