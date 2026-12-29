/**
 * Build a DOM element from text nodes, never from an HTML string.
 *
 * The marketing bento animations append rows imperatively inside their
 * `useEffect` loops. They used to do that with `innerHTML` template strings —
 * harmless with the hardcoded seed data they render, but an `innerHTML` sink
 * is still an XSS sink to static analysis and to the next person who wires
 * real data through it. `append()` with string children creates text nodes.
 */
export function el(
  tag: keyof HTMLElementTagNameMap,
  className: string,
  ...children: (string | Node)[]
): HTMLElement {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children);
  return node;
}
