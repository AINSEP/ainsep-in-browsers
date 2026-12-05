# AINSEP agent plugin

The [`ainsep-browser` skill](ainsep-browser/skills/ainsep-browser/SKILL.md) teaches local agents how to use AINSEP's browser tools. The same skill ships in the portable Agent Plugins and Claude Code layouts. The extension shares tabs with the MCP session. Page actions on shared tabs run directly.

## Connect the installed companion

Install AINSEP and register the companion using the [companion guide](../docs/companion.md). Run the plugin and browser as the same user on the same macOS or Linux machine. Node.js 22 or later must be available to the client.

The plugin's stdio server runs `launch-mcp.mjs`. On each launch it reads `~/.local/share/ainsep/companion.json` and starts the recorded Node executable with the recorded entry and `mcp` as separate arguments. It needs bridge version 14 or later. When discovery is missing or too old, the launcher reports how to install or update AINSEP and the skill has the same setup steps. Restart the MCP server after upgrading AINSEP. Do not bundle or copy the companion into a plugin or host app. [Discovery contract](../docs/companion.md#discover-the-installed-companion)

## Load the plugin

Clients that support portable Agent Plugins can import the release archive ending in `-agent-plugin.zip`. Build it from a checkout with `npm ci` and `npm run build`. The archive contains the manifest, MCP configuration, launcher, and skill. It does not contain the companion.

For local Codex plugin installation, run from the repository or extracted portable ZIP directory:

```sh
codex plugin marketplace add "$PWD/agent-plugin"
codex plugin add ainsep-browser@ainsep-local
```

Start a new local session and select the `ainsep-browser:ainsep-browser` skill. [Codex plugin packaging](https://developers.openai.com/plugins/build/plugins)

For Claude Code, load the plugin directory using `claude --plugin-dir /absolute/path/to/agent-plugin/ainsep-browser` and invoke `/ainsep-browser:ainsep-browser`. [Claude Code plugin guide](https://code.claude.com/docs/en/plugins)

## Configure stdio manually

If the client does not load the plugin's MCP configuration, register the same launcher as a local stdio server. Set the command to `node` or an absolute Node executable path. Give the launcher path as one argument even if it contains spaces:

```json
{
  "command": "node",
  "args": ["/absolute/path/to/agent-plugin/ainsep-browser/launch-mcp.mjs"]
}
```

To select a browser or profile at startup, append separate arguments such as `"--browser", "firefox", "--profile", "work"`. To use only the skill in a client with manual setup, copy the [skill folder](ainsep-browser/skills/ainsep-browser) where the client discovers Agent Skills. Remove any older manual MCP configuration that launches a fixed copy of the companion.

## Try a read first

Open the page to inspect and ask your agent, “Use the ainsep-browser skill to tell me the title of the page I share through AINSEP.” When the request appears, choose **Share with MCP session** in the browser sidebar. The agent should list that tab, read its title and release the grant when done. If the request is missing even though **External agents** shows the companion is connected, close and reopen the sidebar once.
