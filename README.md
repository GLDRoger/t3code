<p align="center">
  <img src="./branding/assets/assets/prod/t3-black-web-icon-192x192.png" width="80" height="80" alt="Kin's icon: a roof over one ember" />
</p>

<h1 align="center">Kin</h1>

Kin is a company assistant you talk to in chats. An owner and their team message a few AI agents, one for each part of the business, such as engineering, finance or growth, the way they would message a colleague. The agents keep track of the company's work, money, mail and promises, follow up when something goes quiet, and prepare the next step for a person to confirm.

It is for people running a small company who want to run it from their phone. It is early software that you host yourself and run from source.

Kin is built on [T3 Code](https://github.com/pingdotgg/t3code#readme), the open-source app for running coding agents, and is a separate project, not affiliated with or endorsed by T3 Code.

## What it does today

- **Chats.** Direct messages with an agent or a person, and group chats where several people and agents talk together. Kin runs in a browser, in a desktop app, and in a phone app.
- **Waiting on you.** One list of what needs you: an agent's question, with the default it will take and when, mail ready to send, a draft to approve.
- **Work.** Tasks, projects and milestones, clients and contacts, deals by stage, and docs with their versions.
- **Money.** Invoices, quotes and receipts as PDFs, bills read from photos or PDFs, bank statements matched row by row, budgets, and what is owed or overdue.
- **Mail and social posts.** An agent drafts mail, or a week of posts, and nothing goes out until a person confirms it on a card.
- **Memory and follow-up.** Agents remember the company's rules, decisions and commitments as Markdown files in a private git repository, and each change shows on a card with Undo. They come back to something at a set time and check in on a schedule, such as each morning.
- **Code.** An agent hands coding work to T3 Code threads running Claude Code or Codex, and follows GitHub reviews and issues. Kin never merges code; a person merges it in GitHub.
- **Limits.** An owner sets a daily spending limit and can stop every agent at once.

## Where it stands

- Early, and changing every day.
- Self-hosted: one Kin server per company, on a machine you own. The reference setup is an always-on Linux machine.
- No published releases, installers, or App Store or Google Play listings. Run it from source.
- Agents run on Claude through Claude Code, signed in to your own plan. Every agent reply is a real model turn and costs money.

## Run it

You need [Vite+](https://viteplus.dev/guide/) (`vp`) and [Claude Code](https://claude.com/product/claude-code), signed in. From a checkout of the `kin` branch:

```sh
vp i
KIN_ENABLED=true T3CODE_DEV_SEED=0 vp run dev --home-dir .t3
```

Open the pairing URL the dev server prints. Then, from another shell, create the first agent, picking a Claude model:

```sh
KIN_ENABLED=true node apps/server/src/bin.ts kin lead create --base-dir .t3 \
  --person kin-default-owner --name "Tech lead" \
  --model claudeAgent:<model>
```

[Running Kin locally](docs/kin/KT.md#running-kin-locally) covers memory, test mail accounts and a model-free way to try it. [The Kin host](ops/kin/host/README.md) covers installing Kin on an always-on Linux machine, with updates and backups.

## The repository

Kin lives on the `kin` branch. `main` mirrors T3 Code and is never committed to.

- [docs/kin/KT.md](docs/kin/KT.md) is the handover brief: what exists, where it lives and how to run it. Start there.
- [docs/kin/VISION.md](docs/kin/VISION.md) is the end goal, [DESIGN.md](docs/kin/DESIGN.md) the design, [PLAN.md](docs/kin/PLAN.md) the roadmap, and [specs/](docs/kin/specs/) each area as built.
- Kin's code is in its own files: [apps/server/src/kin/](apps/server/src/kin/) for the server, [apps/web/src/kin/](apps/web/src/kin/) for web and desktop, [apps/mobile/src/features/chats/](apps/mobile/src/features/chats/) for the phone, and `packages/contracts/src/kin*.ts` and [packages/client-runtime/src/kin/](packages/client-runtime/src/kin/) for what they share.
- The source keeps T3 Code's names so merges from T3 Code stay clean. [scripts/kin-brand.ts](scripts/kin-brand.ts) applies Kin's name, icons and app identities at build time, on a copy. [KIN.md](KIN.md) has the branch, branding and sync rules.
- [docs/kin/RULES.md](docs/kin/RULES.md) lists the mistakes the checks refuse.

## Licence

MIT, as in [LICENSE](LICENSE), which keeps T3 Tools Inc.'s copyright notice from T3 Code.
