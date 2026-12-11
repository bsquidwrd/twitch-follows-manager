/**
 * Event names for the shared bus (ctx.bus, an EventTarget) that lets the follow list view
 * (Phase 2A) and the unfollow queue view (Phase 2B) talk without importing each other.
 *
 * A channel passed between views always has this shape:
 *   @typedef {{ id: string, login: string, displayName: string, profileImageUrl: string }} Channel
 *
 * Dispatch with: ctx.bus.dispatchEvent(new CustomEvent(EVENTS.queueStart, { detail }))
 */

export const EVENTS = Object.freeze({
  /** 2A -> 2B. The user selected channels and asked to start a queue. detail: { channels: Channel[] } */
  queueStart: 'queue-start',
  /** 2B -> 2A. Channels confirmed unfollowed; drop them from the list. detail: { ids: string[] } */
  unfollowed: 'unfollowed',
});
