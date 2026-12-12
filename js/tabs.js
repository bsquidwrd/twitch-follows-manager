/**
 * The Follows, Queue, and History tabs. Panels stay in the page while hidden, so switching keeps
 * everything in them. Follows the ARIA tabs pattern: only the selected tab is in the Tab order, and the
 * arrow keys, Home, and End move between tabs and switch right away.
 */

/** Tab names, matching data-tab in index.html. */
export const TABS = Object.freeze({ follows: 'follows', queue: 'queue', history: 'history' });

/** @param {HTMLElement} tablist  The role="tablist" element; each tab's aria-controls names its panel. */
export function createTabs(tablist) {
  const tabs = /** @type {HTMLElement[]} */ ([...tablist.querySelectorAll('[role="tab"]')]);
  const panelOf = (tab) => document.getElementById(tab.getAttribute('aria-controls'));
  const find = (name) => tabs.find((tab) => tab.dataset.tab === name);

  /**
   * @param {string} name  One of TABS.
   * @param {{ focus?: boolean }} [options]  `focus` scrolls to the top and moves focus to the panel's
   *   heading, for buttons and links outside the tab bar that open a tab.
   */
  function show(name, { focus = false } = {}) {
    const selected = find(name);
    for (const tab of tabs) {
      tab.setAttribute('aria-selected', String(tab === selected));
      tab.tabIndex = tab === selected ? 0 : -1;
      panelOf(tab).hidden = tab !== selected;
    }
    if (focus) {
      window.scrollTo({ top: 0 });
      panelOf(selected).querySelector('h2')?.focus({ preventScroll: true });
    }
  }

  /** @param {string} name  @param {string} text */
  function setLabel(name, text) {
    const tab = find(name);
    if (tab.textContent !== text) tab.textContent = text;
  }

  for (const tab of tabs) {
    tab.addEventListener('click', () => show(tab.dataset.tab));
  }
  tablist.addEventListener('keydown', (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const index = tabs.indexOf(/** @type {HTMLElement} */ (event.target));
    const target = {
      ArrowLeft: (index - 1 + tabs.length) % tabs.length,
      ArrowRight: (index + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    if (index === -1 || target === undefined) return;
    event.preventDefault();
    show(tabs[target].dataset.tab);
    tabs[target].focus();
  });

  return { show, setLabel };
}
