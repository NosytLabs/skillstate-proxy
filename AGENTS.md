# AGENTS.md — skillstate-proxy

A local HTTP proxy for agent workflows that can represent progress as explicit structured state. Docs: https://nosytlabs.github.io/skillstate-proxy/ · npm: skillstate-proxy · Security: SECURITY.md.

## Run / test
Follow README.md and package.json scripts. Verify with the repo's own tests/build before committing.

## Rules for agents
- Read README.md first; it is authoritative over this file.
- Do not commit node_modules, build output, Logs/, or Temp/.
- One logical change per commit; push to main unless a branch workflow is documented.
