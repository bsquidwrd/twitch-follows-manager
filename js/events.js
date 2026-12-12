/**
 * Event names for the shared bus (ctx.bus, an EventTarget) that lets the follow list view
 * and the unfollow queue view talk without importing each other.
 *
 * A channel passed between views always has this shape:
 *   @typedef {{ id: string, login: string, displayName: string, profileImageUrl: string }} Channel
 *
 * Dispatch with: ctx.bus.dispatchEvent(new CustomEvent(EVENTS.queueStart, { detail }))
 */

export const EVENTS = Object.freeze({
  /** Follow list to queue. The user selected channels and asked to start a queue. detail: { channels: Channel[] } */
  queueStart: 'queue-start',
  /** Queue to follow list. Channels confirmed unfollowed; drop them from the list. detail: { ids: string[] } */
  unfollowed: 'unfollowed',
  /**
   * Queue to follow list. A queue became active (started or resumed) or the last one finished or
   * ended. Only sent when the value changes. detail: { active: boolean }
   */
  queueActive: 'queue-active',
});
