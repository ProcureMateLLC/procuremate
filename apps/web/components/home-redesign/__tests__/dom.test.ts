// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { el } from '../dom';

describe('el', () => {
  it('builds nested elements with class names and text children', () => {
    const node = el('div', 'row fade', el('span', 'name', 'Gloves'), el('span', 'v up', '54'));
    expect(node.outerHTML).toBe(
      '<div class="row fade"><span class="name">Gloves</span><span class="v up">54</span></div>',
    );
  });

  it('treats string children as text, never markup', () => {
    const node = el('div', '', '<img src=x onerror=alert(1)>');
    expect(node.querySelector('img')).toBeNull();
    expect(node.textContent).toBe('<img src=x onerror=alert(1)>');
  });

  it('omits the class attribute when className is empty', () => {
    expect(el('b', '', 'x').outerHTML).toBe('<b>x</b>');
  });
});
