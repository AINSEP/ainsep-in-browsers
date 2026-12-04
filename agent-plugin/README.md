# AINSEP agent plugin

The [`ainsep-browser` skill](ainsep-browser/skills/ainsep-browser/SKILL.md) teaches local agents how to use AINSEP's browser tools. The same skill ships in the portable Agent Plugins and Claude Code layouts. The extension shares tabs with the MCP session. Page actions on shared tabs run directly.

## Connect the companion

Install AINSEP and register the companion using the [companion guide](../docs/companion.md). In the browser sidebar, open **Settings → External agents** and choose **Connect companion**. The extension and MCP client run on the same macOS or Linux machine. Node.js 22 or later is required.

Use the absolute path to your Node executable and a single argument for the full path to `ainsep.mjs`, even if it contains spaces. In the examples below, run these assignments from the repository or extracted portable ZIP directory containing `apps/`.

```sh
ainsep_node="$(command -v node)"
ainsep_entry="$PWD/src/companion/ainsep.mjs"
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
    "command": ["/absolute/path/to/node", "/absolute/path/to/AINSEP in Browsers/src/companion/ainsep.mjs", "mcp"]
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

## Other MCP clients

Any MCP client that supports a stdio server can run `ainsep.mjs mcp` with the absolute Node command and arguments above. Install the [skill folder](ainsep-browser/skills/ainsep-browser) where your client discovers Agent Skills, or give the agent the `SKILL.md` path directly. Clients set their own tool permissions and call timeouts. Allow enough time for long waits, compound calls and manual handoffs.

Clients that support plugin ZIP imports can use the release archive ending in `-agent-plugin.zip`. Build it from a checkout with `npm run build`. The archive root contains `plugin.json` and `skills/`.

## Try a read first

Open the page to inspect and ask your agent, “Use the ainsep-browser skill to tell me the title of the page I share through AINSEP.” When the request appears, choose **Share with MCP session** in the browser sidebar. The agent should list that tab, read its title and release the grant when done. If the request is missing even though **External agents** shows the companion is connected, close and reopen the sidebar once.
