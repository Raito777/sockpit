#!/usr/bin/env bash
# One-time GitHub settings of the repository (description, topics, security features, rulesets for main).
# Requires the GitHub CLI, logged in as an admin of the repository: gh auth login
# Run from the root of the repository: bash scripts/github-settings.sh
# Safe to run again: rulesets that already exist (same name) are updated, not duplicated.
# Not possible through the API: the social preview image (Settings → General → Social preview → .github/assets/social-preview.png).
set -euo pipefail

REPO="${REPO:-Raito777/sockpit}"

DESCRIPTION="The flight recorder for your WebSocket and Socket.IO traffic: record, replay message by message, capture the 30 s before a crash, and let an AI explain it over MCP. Self-hosted alternative to Socket.IO Admin UI for recording and replay."
TOPICS=(websocket socket-io socketio realtime multiplayer game-development nodejs typescript debugging devtools observability recorder replay flight-recorder mcp mcp-server ai-debugging self-hosted docker sqlite)

echo "→ description and topics"
gh repo edit "$REPO" --description "$DESCRIPTION" --homepage "https://www.npmjs.com/package/@sockpit/agent"
topic_args=()
for t in "${TOPICS[@]}"; do topic_args+=(--add-topic "$t"); done
gh repo edit "$REPO" "${topic_args[@]}"

echo "→ private vulnerability reporting, Dependabot alerts and security updates"
gh api -X PUT "repos/$REPO/private-vulnerability-reporting" --silent
gh api -X PUT "repos/$REPO/vulnerability-alerts" --silent
gh api -X PUT "repos/$REPO/automated-security-fixes" --silent

echo "→ rulesets for main"
for file in .github/rulesets/*.json; do
  name=$(node -p "require('./$file').name")
  id=$(gh api "repos/$REPO/rulesets" --jq ".[] | select(.name == \"$name\") | .id")
  if [ -n "$id" ]; then
    gh api -X PUT "repos/$REPO/rulesets/$id" --input "$file" --silent && echo "  updated: $name"
  else
    gh api -X POST "repos/$REPO/rulesets" --input "$file" --silent && echo "  created: $name"
  fi
done

echo "Done. Remaining by hand: Settings → General → Social preview → upload .github/assets/social-preview.png"
