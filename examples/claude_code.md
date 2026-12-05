# Claude Code Setup

Add `@normahub/mcp-server` using your user scope so credentials never
enter repository files:

```bash
export NORMAHUB_API_KEY="nr_hub_your_key_here"
claude mcp add --scope user normahub \
  -e NORMAHUB_API_KEY="$NORMAHUB_API_KEY" \
  -- npx -y @normahub/mcp-server
```

Verify registration:

```bash
claude mcp list
```
