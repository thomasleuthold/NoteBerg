/**
 * Focus `target` once its dialog has rendered — unless focus is already inside
 * it by then. Someone (or a password manager) who clicked into a field and
 * started typing in those first moments keeps their place: an unconditional
 * delayed focus() moved the caret mid-typing, and the rest of the confirm
 * password went into the first field ("Passwords do not match").
 *
 * @param {HTMLElement} target
 * @param {{within?: Element|null, delay?: number, select?: boolean}} [options]
 *   within: the region that counts as "already inside"; defaults to the
 *   target's `.modal-overlay`. select: also select the field's text.
 */
export function focusSoon(target, { within, delay = 100, select = false } = {}) {
  const region = within ?? target.closest(".modal-overlay") ?? target;
  setTimeout(() => {
    if (region.contains(target.ownerDocument.activeElement)) return;
    target.focus();
    if (select) target.select?.();
  }, delay);
}
