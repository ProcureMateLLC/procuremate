/**
 * Where typing happens. The hints leave such a field alone: it keeps Escape for itself
 * (the Argus bar closes its panel), and the hints do not pull focus out of it.
 */
export function isTextField(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
  );
}
