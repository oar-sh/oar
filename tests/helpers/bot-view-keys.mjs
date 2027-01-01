// The keys of a bot as GET /api/bots lists it (telegram-bot-service.mjs,
// view()). The bot specs check the relay's answer against this list, and
// server/services/telegram-bot-view-keys.test.mjs checks the service's view
// against it: a key added on one side and not the other fails a unit test,
// not only a browser run.
export const BOT_VIEW_KEYS = Object.freeze([
  'chatLinked',
  'createdAt',
  'flags',
  'hasToken',
  'id',
  'linkCode',
  'locale',
  'mode',
  'name',
  'poll',
  'sessions',
  'updatedAt',
  'username',
]);

/** The keys of a bot view, sorted, to compare with BOT_VIEW_KEYS. */
export function botViewKeys(view) {
  return Object.keys(view || {}).sort();
}
