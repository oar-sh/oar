// The entries of New Chat's Claude Cloud suggestion lists (repository and
// branch): one button per suggestion, the marked one selected, and a note
// under them when the repository list could not be read. journal-view.js
// decides what is offered and owns the list element.

export function cloudSuggestionListNodes(suggestions = [], active = -1, note = '') {
  const nodes = suggestions.map((suggestion, index) => {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'new-conversation-cloud-suggest-item';
    item.setAttribute('role', 'option');
    item.setAttribute('aria-selected', index === active ? 'true' : 'false');
    item.dataset.value = suggestion.value;
    const label = document.createElement('span');
    label.textContent = suggestion.label;
    item.append(label);
    if (suggestion.meta) {
      const meta = document.createElement('span');
      meta.className = 'new-conversation-cloud-suggest-meta';
      meta.textContent = suggestion.meta;
      item.append(meta);
    }
    return item;
  });
  if (note) {
    const line = document.createElement('div');
    line.className = 'new-conversation-cloud-suggest-note';
    line.textContent = note;
    nodes.push(line);
  }
  return nodes;
}
