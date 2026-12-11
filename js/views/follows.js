/**
 * Follow list view. Owned by Phase 2A (with css/follows.css and any js/views/follows-*.js
 * helpers it adds).
 *
 * Responsibilities: load Get Followed Channels (all pages), enrich with Get Users and Get Streams
 * (100 ids per call via chunk()), render rows with filter / search / sort and selection, fetch each
 * channel's latest VOD in the background with runThrottled() and show progress, and dispatch
 * EVENTS.queueStart with the selected channels. Listen for EVENTS.unfollowed to drop rows.
 *
 * @param {HTMLElement} root  The #follows-view section. Render only inside it.
 * @param {import('../app.js').ViewContext} ctx
 */
export function initFollowsView(root, ctx) {
  const note = document.createElement('p');
  note.className = 'placeholder';
  note.textContent = `Follow list for ${ctx.user.displayName} goes here.`;
  root.replaceChildren(note);
}
