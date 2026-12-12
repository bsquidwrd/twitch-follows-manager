/**
 * Confirmation modal, used instead of window.confirm.
 *
 * Built on <dialog>.showModal(), which keeps keyboard focus inside, closes on Escape, and makes the
 * rest of the page inert. Unlike window.confirm it does not freeze the page: background work and
 * other tabs carry on while it is open, so callers must re-check their state after the answer.
 */

/**
 * @param {object} options
 * @param {string} options.title  A short question.
 * @param {string[]} options.body  One paragraph each.
 * @param {string} options.confirm  Label of the button that goes ahead; say what it does.
 * @param {boolean} [options.danger]  Style that button as destructive.
 * @param {AbortSignal} [options.signal]  Closes the dialog, as if cancelled, when it aborts.
 * @returns {Promise<boolean>}  true only when the user chose to go ahead.
 */
export function confirmDialog({ title, body, confirm, danger = false, signal }) {
  if (signal?.aborted) return Promise.resolve(false);

  const opener = document.activeElement;
  const dialog = /** @type {HTMLDialogElement} */ (document.createElement('dialog'));
  dialog.className = 'dialog';
  dialog.setAttribute('aria-labelledby', 'dialog-title');
  dialog.setAttribute('aria-describedby', 'dialog-body');

  const heading = document.createElement('h2');
  heading.id = 'dialog-title';
  heading.textContent = title;

  const text = document.createElement('div');
  text.id = 'dialog-body';
  for (const paragraph of body) {
    const p = document.createElement('p');
    p.textContent = paragraph;
    text.append(p);
  }

  const button = (label, className, answer) => {
    const node = document.createElement('button');
    node.type = 'button';
    node.className = className;
    node.textContent = label;
    node.addEventListener('click', () => dialog.close(answer));
    return node;
  };
  const actions = document.createElement('div');
  actions.className = 'dialog-actions';
  // Cancel comes first, so it gets focus when the dialog opens.
  actions.append(
    button('Cancel', 'button', ''),
    button(confirm, danger ? 'button button-danger' : 'button button-primary', 'ok'),
  );
  dialog.append(heading, text, actions);
  document.body.append(dialog);

  return new Promise((resolve) => {
    const onAbort = () => dialog.close('');
    signal?.addEventListener('abort', onAbort, { once: true });
    dialog.addEventListener('close', () => {
      signal?.removeEventListener('abort', onAbort);
      dialog.remove();
      // The browser returns focus to the opener, unless a re-render replaced it meanwhile.
      const key = opener instanceof HTMLElement && !opener.isConnected ? opener.dataset.focusKey : undefined;
      if (key) {
        /** @type {HTMLElement | null} */ (document.querySelector(`[data-focus-key="${CSS.escape(key)}"]`))?.focus();
      }
      resolve(dialog.returnValue === 'ok');
    }, { once: true });
    dialog.showModal();
  });
}
