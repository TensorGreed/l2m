---
title: "Quickstart: run L2M with Docker and a first workflow"
description: "Start L2M with one Docker command, sign in with the printed admin password and run a starter workflow. No Node.js, no model key."
---

# Quickstart

Run L2M on your machine with Docker, sign in and run a first workflow. It takes a few minutes and needs no model key.
To work on L2M itself instead, see [Run from source](./run-from-source.md).

## Start L2M

You need Docker with Compose v2 (Docker Desktop, or Docker Engine with the compose plugin). In an empty folder, run:

```bash
curl -fsSL https://lsquarem.com/install.sh | sh
```

The installer downloads the release's compose file into `./l2m`, starts L2M and waits until it answers. It ends with:

```text
L2M is running: http://localhost:8080
Sign in with
  email:    admin@l2m.local
  password: <generated>
```

Copy the password. Lost it? Read it again with
`cd l2m && docker compose exec api cat /app/apps/api/data/quickstart/initial-admin-password`.

Port 8080 taken? The installer says so and stops. Run it again with another port:
`curl -fsSL https://lsquarem.com/install.sh | L2M_PORT=9000 sh`. More options, and the same install without the
script: [Install with Docker](./install.md).

## Sign in and run your first workflow

1. Open `http://localhost:8080`. Sign in with the admin account the installer printed: **Email** is `admin@l2m.local` and **Password** is the generated password. Click **Sign in**.
2. The **Welcome to L2M** window opens. Click **Run a starter**.
3. **Templates** opens on the **Starters**: small workflows that run on built-in sample data, with no model, key or server. On **CSV to JSON: parse, sort and total**, click **Use Template**. The new workflow opens in the editor.
4. Click **Run workflow** (the play button at the top right). The run takes a moment; the status next to the workflow name then reads **last run** with the number of nodes that ran, all **ok**.
5. Double-click a node, such as **Units per region**, to see what went in and what came out.

Closed the welcome window? **Home** shows three **New** cards (Chat agent, Automation, Ask your documents) and then the same **Starters**: click **Use** on one. To build your own, click **Describe it…** on **Home** (it needs a model key, added under **Secrets**) or **New workflow**. See [Starter templates](./starter-templates.md).

Change the admin password under **Settings → Security → Password**.

## Next

- [Build your first MCP agent](./build-your-first-mcp-agent.md): an agent wired to MCP tools, then a real model and a real MCP server.
- [Starter templates](./starter-templates.md): what each starter shows.
- [Install with Docker](./install.md): settings, upgrades, a local Ollama, backups.
