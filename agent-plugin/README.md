# AINSEP agent plugin

The [`ainsep-browser` skill](ainsep-browser/skills/ainsep-browser/SKILL.md) teaches local agents how to use AINSEP's browser tools. The same skill ships in the portable Agent Plugins and Claude Code layouts. The extension grants access to each tab and reviews actions in the browser sidebar.

## Connect the companion

Install AINSEP and register the companion using the [companion guide](../apps/chrome-native-host/README.md). In the browser sidebar, open **Settings → External agents** and choose **Connect companion**. The extension and MCP client run on the same macOS or Linux machine. Node.js 22 or later is required.

Use the absolute path to your Node executable and a single argument for the full path to `ainsep.mjs`, even if it contains spaces. In the examples below, run these assignments from the repository or extracted portable ZIP directory containing `apps/`.

```sh
ainsep_node="$(command -v node)"
ainsep_entry="$PWD/apps/chrome-native-host/ainsep.mjs"
```

The examples use the default Chrome endpoint. For Firefox, the command's argument list ends in `mcp --browser firefox`. For a named profile, also append `--profile ALIAS` matching the alias saved in **External agents**. Give each configured endpoint a distinct client server name. In JSON, place each argument, including each flag and value, in its own array entry.

## Codex

Run from the repository or extracted portable ZIP directory.

```sh
codex plugin marketplace add "$PWD/agent-plugin"
codex plugin add ainsep-browser@ainsep-local
codex mcp add ainsep -- "$ainsep_node" "$ainsep_entry" mcp
```

Start a new local Codex session and select the `ainsep-browser:ainsep-browser` skill, or ask Codex to use the AINSEP skill. If an older Codex build lacks these plugin commands, copy the skill folder to the target workspace's `.agents/skills/` and still register MCP. [Codex plugin packaging](https://developers.openai.com/plugins/build/plugins)

## Claude Code

From the workspace you want Claude Code to use, register the companion and load the plugin with its absolute path. For Firefox or a named endpoint, append the companion flags after `mcp`.

```sh
claude mcp add --transport stdio ainsep -- "$ainsep_node" "$ainsep_entry" mcp
claude --plugin-dir "/absolute/path/to/AINSEP in Browsers/agent-plugin/ainsep-browser"
```

Invoke the plugin skill with `/ainsep-browser:ainsep-browser` and describe what you want to do in the tab. [Claude Code plugin guide](https://code.claude.com/docs/en/plugins)

## OpenCode

Copy the [`ainsep-browser` skill folder](ainsep-browser/skills/ainsep-browser) into the target workspace's `.agents/skills/`. Add the following entry under `mcp` in OpenCode V1 or under `mcp.servers` in OpenCode V2. In V2, add `"protocol": "legacy"` to this entry to select the companion's MCP handshake directly.

```json
{
  "ainsep": {
    "type": "local",
    "command": ["/absolute/path/to/node", "/absolute/path/to/AINSEP in Browsers/apps/chrome-native-host/ainsep.mjs", "mcp"]
  }
}
```

Check `opencode mcp list` and ask the agent to load the `ainsep-browser` skill. [OpenCode V1 MCP](https://opencode.ai/v1/docs/mcp-servers/) · [OpenCode V2 MCP](https://opencode.ai/docs/mcp-servers/) · [OpenCode skill discovery](https://opencode.ai/docs/skills/)

## Gemini CLI and Google Antigravity

Copy the [`ainsep-browser` skill folder](ainsep-browser/skills/ainsep-browser) into the target workspace's `.agents/skills/`. From that workspace, register the companion with the client you use. The variables below must still contain the absolute paths from the companion setup.

```sh
gemini mcp add --transport stdio ainsep "$ainsep_node" "$ainsep_entry" mcp
agy mcp add ainsep -- "$ainsep_node" "$ainsep_entry" mcp
```

When adding companion flags in Gemini CLI, put `--` immediately before the first flag passed to `ainsep.mjs`. In Gemini CLI, check skill discovery with `/skills list`. In Antigravity CLI, invoke `/ainsep-browser`. In the Antigravity App or IDE, add the same `command` and `args` under `mcpServers.ainsep` in the client MCP config. [Gemini CLI skills](https://geminicli.com/docs/cli/using-agent-skills/) · [Gemini CLI MCP](https://geminicli.com/docs/tools/mcp-server/) · [Antigravity skills](https://antigravity.google/docs/ide/skills) · [Antigravity MCP](https://antigravity.google/docs/mcp)

## DoItForMe

1. Open **Agent Plugins → Add a plugin**. Import the release file ending in `-agent-plugin.zip`, review it, and choose **Install plugin**. Enable it in **Agent Plugins → Installed**.
2. Open **Integrations → External MCP**, add a **Stdio** server named **Ainsep**, and enter the absolute Node command and argument list from the [companion guide](../apps/chrome-native-host/README.md). Grant `browser_list_tabs` and `browser_snapshot` for reads, `browser_request_tab` and `browser_release_tab` to manage grants, and the other tools required by your task.
3. Select Claude Code or Codex in DoItForMe and ask it to use the `ainsep-browser` skill. DoItForMe gives an MCP call 30 seconds, including time for browser review.

To create the import ZIP from a checkout, run this from the repository root. The archive root contains `plugin.json` and `skills/`.

```sh
(cd agent-plugin/ainsep-browser && zip -r ../../ainsep-browser-agent-plugin.zip plugin.json skills)
```

## Other local MCP clients

Install the [`ainsep-browser` skill folder](ainsep-browser/skills/ainsep-browser) wherever the client discovers Agent Skills, or give the agent the `SKILL.md` path directly. Register `ainsep.mjs mcp` as a local stdio server. Use the published browser tool schema and only grant the tools needed for the requested task.

## Try a read first

Open the page to inspect and ask your agent, “Use the ainsep-browser skill to tell me the title of the page I share through AINSEP.” When the request appears, choose **Share with MCP session** in the browser sidebar. The agent should list that tab, read its title and release the grant when done. If the request is missing even though **External agents** shows the companion is connected, close and reopen the sidebar once.
