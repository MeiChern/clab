<p align="center">
  <img src="build/icon-512.png" width="112" height="112" alt="Clab logo">
</p>
<h1 align="center">Clab</h1>
<p align="center">Chat with your Agents individually, or bring them together to divide the work.</p>
<p align="center"><a href="https://clab.work/">Website</a> · <a href="https://github.com/Rimagination/clab/releases/latest">Download for Windows</a> · <a href="./README.md">简体中文</a></p>
<p align="center"><a href="#what-it-is">What it is</a> · <a href="#what-you-can-do">What you can do</a> · <a href="#quick-start">Quick start</a> · <a href="#data--privacy">Data &amp; privacy</a> · <a href="#further-reading">Further reading</a> · <a href="#acknowledgments">Acknowledgments</a></p>

![Codex, Claude Code, Gemini CLI, and WorkBuddy chats in the Clab conversation list](website/assets/product-inbox.webp)

## What it is

Clab is a local desktop workspace for working with multiple Agents. Open Codex, Claude Code, Gemini CLI, and others from one conversation list, or add them to a group and @mention each Agent with a separate assignment. Their replies appear in the same chat.

## What you can do

| Task | How it works |
| --- | --- |
| Switch between Agents | Open each conversation from one list and pick up where you left off. |
| Divide a task | Add Agents to a group, @mention them with assignments, and read their individual replies. |
| Investigate a research question | Use Deep Research to split up source checks and review the evidence in the report. |
| Hand off context | Forward a message or conversation to another Agent and add the next instruction. |
| Act on GitHub PR feedback | Review failed checks and comments, then send them back to the original task. |
| Continue on a phone | Pair a browser with the host computer to view progress and send a follow-up. |

## Quick start

1. Download the Clab 0.1.0 Windows x64 installer from [GitHub Releases](https://github.com/Rimagination/clab/releases/latest) and launch Clab.
2. Open Contacts and choose an Agent that is already signed in. Use Get Agents to see installation or sign-in options.
3. Create a group and give each Agent one assignment. For example, have Codex draft a registration form, Claude Code check the flow, and Gemini CLI write an announcement.

Each provider manages its Agent's sign-in, usage, and charges. Available tools depend on the Agent's configuration. The paired host needs to be online for remote chat.

## Further reading

- [Build and verify from source](./DEVELOPMENT.md)
- [Group collaboration](./docs/group-collaboration.md) and [research experiments](./docs/research-experiments.md)
- [Changelog](./CHANGELOG.md) and [GitHub Issues](https://github.com/Rimagination/clab/issues)

<details>
<summary>Agent integrations and developer notes</summary>

## Built-in Agents

16 integration definitions:

| Agent | Agent | Agent | Agent |
|---|---|---|---|
| WorkBuddy | Codex | Gemini | OpenCode |
| Claude Code | Hermes | Cursor | Qoder |
| Qoder CN | Doubao | ZCode | Kimi |
| Pi | Antigravity CLI | Kimi Code CLI | Trae (retired) |

**Antigravity CLI** uses Google's ACP transport. On Windows, download and verify the managed runtime from Get Agents or the Antigravity details pane. Clab also supports an existing `agy` installation (1.5.0 or later). Open the sign-in terminal in the details pane to authorize with Google. [Google ACP docs](https://antigravity.google/docs/cli/acp)

Built-in integrations detect predefined commands and installation paths.

- **CLI and ACP**: Clab looks for known agent commands in `PATH` and per-agent installation directories. ACP agents exchange messages and permission requests over the standard protocol.
- **Official SDK integrations.** WorkBuddy components come with Clab, Codex runtime components download on demand, and the Claude Code details page shows how to install its SDK separately. See [THIRD-PARTY.md](./THIRD-PARTY.md) for licensing.

> Trae is currently retired: it only recognizes `traecli` (enterprise edition); the IDE-bundled `trae-cn` is a VS Code shim that would be treated as an executable path and open a graphical window. The definition is kept — restoring it only requires removing the id from `RETIRED_AGENT_IDS`.

![Contacts](docs/screenshots/01-contacts.png)

*The address book is a flat list with online Agents first; avatar badges and row-end status words are real probing results, not settings.*

## Tech stack

| Layer | Choice |
|---|---|
| Desktop shell | Electron |
| Frontend | React 18 + TypeScript + Vite + TDesign |
| Backend | Express, inlined into the main process at build time |
| Database | `node:sqlite` (Node 22 built-in, **not** better-sqlite3) |
| Agent access | Vendor SDKs (`@tencent-ai/agent-sdk` / `@anthropic-ai/claude-agent-sdk` / `@openai/codex-sdk`) and each Agent's own CLI, two channels |
| Terminal | `node-pty` |

## Project layout

```
clab/
├── electron/          Main process: window, tray, CDP, terminal, updates
├── server/            Inlined backend: routes, Agent registry, database, run hub
│   └── agents/        16 Agent definitions and probing logic
├── shared/            Types and event protocols shared between frontend and backend
├── src/               Renderer (React)
│   ├── components/    UI components
│   ├── hooks/         Data and state hooks
│   └── assets/        Icons and static assets
├── scripts/           Build, packaging and verification scripts (see below)
├── build/             Packaging assets (icon sources and ICO)
└── patches/           Dependency patches
```

## Development

```bash
npm run build          # Build frontend and main process into dist/ and dist-electron/
npm run dev            # Hot-reload dev mode (frontend 5173 + backend 3000)
npm run screenshots    # Regenerate README screenshots (offline fixtures, no real data touched)
```

Finer build, packaging and verification details in [DEVELOPMENT.md](./DEVELOPMENT.md).

## Verification

The repo ships a self-built verification chain — not unit tests, but **assertions of observable behavior inside the real UI**: Playwright drives the local Chrome against real pages, clicking with real mouse coordinates where needed and self-verifying the hit.

```bash
npm run verify:ui      # Main chain, currently 139 segments serial (count per package.json)
npm run verify:logo    # Icon assets vs in-app markers consistency
npm run verify:package # Byte-level checks of packaged artifacts
```

Currently **192** `verify:*` scripts (excluding `verify:ui` itself), with 139 segments mounted on `verify:ui` and
4 in CI; the rest are registered per `scripts/gate-registry.json` with reasons for staying off-chain, guarded by
`verify:gate-registry` (new scripts must not skip registration). Coverage: concurrency, themes, density, deep links,
the stop chain and other regression-prone spots. Counts drift with versions — read `package.json` for current values.

</details>

## Data & privacy

Runtime data lives entirely in `data/`, **never committed** (blocked by `.gitignore`):

| File | Contents |
|---|---|
| `chat.db` | Sessions and messages — real conversation content |
| `agent-credentials.json` | API keys / access tokens per Agent |
| `permission-rules.json` | Custom permission rules |
| `images/` | Generated images |

The app collects no statistics, no analytics, no crash reporting, and has no install ID — there is no telemetry module in the codebase. Keys are read from environment variables or local credential files only, never written into source.

Out-of-bounds operations get intercepted and asked:

![Permission gate](docs/screenshots/04-settings.png)

*The server ships 23 dangerous-command classes + 14 confirmation classes built in; `rm -rf` and force-pushing main are rejected outright in any mode.*

## Acknowledgments

Thanks to the teams and creators who shared their products, designs, and engineering work.

| Project | What informed Clab |
| --- | --- |
| [AionUi](https://github.com/iOfficeAI/AionUi) | Agent onboarding, file previews, and mobile access. |
| [Douchat](https://github.com/thinkany-ai/douchat) | The contact list and multi-agent group chat. |
| [OpenBot](https://github.com/nightly-labs/openbot) | Task handoffs and recovery when a task fails. |
| [T3 Code](https://github.com/pingdotgg/t3code) · [BaoCode](https://github.com/baocode-dev/baocode) | Reviewing code changes and following up on review feedback. |
| [Persona Side](https://personaside.com/) | Continuing chats across devices, handling pending items on a phone, and the website's layout and illustrations. |
| [Claude Research](https://www.anthropic.com/research/multi-agent-research-system) | Breaking down research questions, searching in parallel, and synthesizing findings. |
| [ClawsGO](https://clawsgo.ai/) | Revealing features as visitors scroll. |
| [DeepSeek Harness](https://deepseek.com/harness/) | Short copy paired with individual product demos. |
| [Designeer](https://designeer.xyz/) | Finding and comparing website design references. |
| [ScanSci PDF](https://github.com/Rimagination/scansci-pdf) | The README's project introduction and quick-start structure. |

Thanks also to the maintainers of the protocols, libraries, and tools Clab uses. See [third-party licenses](./THIRD-PARTY.md) and [trademark notices](./TRADEMARKS.md) for attribution details.

## License

[MIT](./LICENSE) — free to use, modify, distribute and commercialize, provided the copyright notice is kept.

Icons under `src/assets/agent-logos/` are trademarks of their respective Agent vendors and are **not** covered by the MIT license — see [TRADEMARKS.md](./TRADEMARKS.md).

Third-party components bundled in the installer (Electron, express, node-pty, etc.) carry their own licenses;
the full list is in [THIRD-PARTY-LICENSES.txt](./THIRD-PARTY-LICENSES.txt), also visible in-app under
"Settings → About & privacy → Third-party licenses". Details in [THIRD-PARTY.md](./THIRD-PARTY.md).

## Security

Please report vulnerabilities through the private disclosure channel, not public issues. See [SECURITY.md](./SECURITY.md).

The repo ships a pre-commit secret scan: after cloning, run `npm run hooks:install` once — every commit will then check
the staging area for potential secrets. Rules and acceptance criteria: `scripts/secret-scan.mjs` and `npm run verify:hooks`.

## Contributing

External PRs are not accepted for now. Open issues for problems and suggestions; security vulnerabilities go through the private channel above.
Details in [CONTRIBUTING.md](./CONTRIBUTING.md).
