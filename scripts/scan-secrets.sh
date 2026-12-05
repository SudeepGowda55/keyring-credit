#!/bin/sh
# Refuse to commit anything that looks like an API key. Patterns are split so this file never matches itself.
p="sk""-proj-|nvapi""-|gsk""_|sk""-ant-|302e0201""00300506032b6570|30300201""00300706052b8104000a"
if git diff --cached -U0 | grep -E "^\+" | grep -Eq "$p"; then echo "secret-like string staged; aborting commit" >&2; exit 1; fi
