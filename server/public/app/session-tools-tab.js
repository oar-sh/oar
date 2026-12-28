// The 🧠 modal's 🧰 Tools tab: one session's tool selection. A switch writes
// the one key (PATCH …/preferences { tools: { key: bool } }); "Reset to
// default" sends tools: "default". The session's map comes with the
// conversation payload and the conversation_preferences_updated event; the
// defaults it is compared with come from Settings → Tools' payload. When
// either changes, the tab and the composer's label are drawn again.

import { updateConversationPreferences } from './api-client.js';
import { scheduleComposerSettingsSync } from './composer-settings-ui.js';
import { refreshContextToolsPanel } from './context-media-tab.js';
import { CLIENT_ID, conversations } from './store.js';
import { renderSessionToolsTabHtml, sessionToolsOffCount } from './session-tools-view.mjs';
import { loadToolsDefaults, subscribeToolsDefaults, toolsDefaultForProvider } from './tools-settings-ui.js';

let deps = {
  writePreferences: (id, body) => updateConversationPreferences(id, body),
  onToolsChanged: (conversationId) => {
    refreshContextToolsPanel(conversationId);
    scheduleComposerSettingsSync();
  },
};

subscribeToolsDefaults(() => { try { deps.onToolsChanged(''); } catch {} });

function providerOf(conversation) {
  return String(conversation?.runtimeProviderType || conversation?.providerType || 'github').trim().toLowerCase() || 'github';
}

/** A conversation's tool map as the page knows it (null when the payload has none). */
export function conversationTools(conversationId) {
  const conversation = conversations[String(conversationId || '').trim()];
  return conversation?.tools && typeof conversation.tools === 'object' ? conversation.tools : null;
}

/** How many tools the conversation has off, of those its provider can switch: the composer's count. */
export function conversationToolsOffCount(conversationId) {
  const conversation = conversations[String(conversationId || '').trim()];
  return sessionToolsOffCount(conversationTools(conversationId), providerOf(conversation));
}

/** The tab's body for one conversation. */
export function renderSessionToolsPanel(conversationId) {
  const id = String(conversationId || '').trim();
  const conversation = conversations[id];
  const provider = providerOf(conversation);
  // The defaults are read once; the dots show when they are in.
  const toolsDefault = toolsDefaultForProvider(provider);
  if (!toolsDefault) void loadToolsDefaults();
  return renderSessionToolsTabHtml({ conversationId: id, provider, tools: conversationTools(id), toolsDefault, mcp: conversation?.mcp || null });
}

function storeTools(conversationId, tools) {
  if (!tools || typeof tools !== 'object' || !conversations[conversationId]) return;
  conversations[conversationId] = { ...conversations[conversationId], tools };
  try { deps.onToolsChanged(conversationId); } catch {}
}

/** The conversation_preferences_updated event's `tools` (an older relay sends none: kept). */
export function applyBroadcastTools(conversationId, tools) {
  storeTools(String(conversationId || '').trim(), tools);
}

async function write(conversationId, tools, control) {
  if (control) control.disabled = true;
  try {
    const answer = await deps.writePreferences(conversationId, { clientId: CLIENT_ID, tools });
    if (answer?.tools) {
      // The MCP rows' "on" follows the answer's map until the next read brings fresh rows.
      const mcp = conversations[conversationId]?.mcp;
      if (Array.isArray(mcp)) conversations[conversationId] = { ...conversations[conversationId], mcp: mcp.map((row) => ({ ...row, on: answer.tools[`mcp.${row.name}`] === true })) };
      storeTools(conversationId, answer.tools);
    }
    else try { deps.onToolsChanged(conversationId); } catch {}
  } finally {
    if (control?.isConnected) control.disabled = false;
  }
}

/** A change inside the modal body: a switch or the reset button. Answers whether it was ours. */
export function handleSessionToolsEvent(event) {
  const target = event?.target instanceof Element ? event.target : null;
  if (!target) return false;
  if (event.type === 'change') {
    const box = target.closest('input[data-session-tool]');
    if (!box) return false;
    void write(String(box.dataset.conversationId || ''), { [box.dataset.sessionTool]: box.checked === true }, box);
    return true;
  }
  if (event.type === 'click') {
    const reset = target.closest('[data-session-tools-reset]');
    if (!reset) return false;
    void write(String(reset.dataset.conversationId || ''), 'default', reset);
    return true;
  }
  return false;
}

/** Tests: the API and what follows a change can be swapped. */
export function initSessionToolsTab(options = {}) {
  deps = { ...deps, ...(options && typeof options === 'object' ? options : {}) };
}
