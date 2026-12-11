/**
 * Unfollow queue and history view. Owned by Phase 2B (with css/queue.css and any
 * js/views/queue-*.js helpers it adds).
 *
 * Responsibilities: listen for EVENTS.queueStart, persist the in-progress queue under
 * KEYS.queue, open https://www.twitch.tv/<login> for each step, re-check the follow on
 * visibilitychange with Get Followed Channels (user_id + broadcaster_id), offer retry / re-check /
 * skip, resume a saved queue on load, save finished queues under KEYS.history and render them, and
 * dispatch EVENTS.unfollowed for confirmed unfollows.
 *
 * @param {HTMLElement} root  The #queue-view section. Render only inside it.
 * @param {import('../app.js').ViewContext} ctx
 */
export function initQueueView(root, ctx) {
  const note = document.createElement('p');
  note.className = 'placeholder';
  note.textContent = 'Unfollow queue and history go here.';
  root.replaceChildren(note);
}
