// The Codex engine is a native binary, not a module: nothing imports this file
// to run it. server/openai-codex/codex-binary.mjs finds the platform package's
// vendor folder by path inside the store folder and checks every file of it
// against shared/openai-codex.mjs before each spawn. The store wants one entry
// per pins folder; this one only names what the folder installs.
export const packageName = '@openai/codex';
