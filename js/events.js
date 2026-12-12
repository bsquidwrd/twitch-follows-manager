/**
 * Event names for the shared bus (ctx.bus, an EventTarget) that lets the follow list view
 * and the unfollow queue view talk without importing each other.
 *
 * A channel shared between views (see js/selection.js) always has this shape:
 *   @typedef {{ id: string, login: string, displayName: string, profileImageUrl: string }} Channel
 *
 * Dispatch with: ctx.bus.dispatchEvent(new CustomEvent(EVENTS.unfollowed, { detail }))
 */

export const EVENTS = Object.freeze({
  /** Selection to both views. The selected channels changed; read them from ctx.selection. No detail. */
  selectionChanged: 'selection-changed',
  /** Queue to follow list. Channels confirmed unfollowed; drop them from the list. detail: { ids: string[] } */
  unfollowed: 'unfollowed',
});
