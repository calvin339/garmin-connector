# Garmin connector for Claude

A small read-only MCP server that lets Claude read your own Garmin data. It runs on Cloudflare Workers and uses Garmin's Personal API.

It needs two secrets, set in Cloudflare and never saved in this repo:

- `GARMIN_API_KEY`: your key from Garmin Connect
- `CONNECTOR_SECRET`: a random password of at least 24 characters that Claude sends with each request
