import { expect, type Page } from '@playwright/test';
import { homeCameraLayout, type HomeCameraLayout } from '../../../lib/cameras/home-camera-grid';

/** PM-643's acceptance matrix: desktop, tablet-landscape, tablet and phone widths. */
export const HOME_GRID_WIDTHS = [1440, 1024, 768, 375] as const;
export const HOME_GRID_COUNTS = [1, 2, 3, 4, 5, 6, 9, 10] as const;

/** The grid's own rule (design.css): two columns from 660px, threes from 1080px. */
export function expectedHomeColumns(layout: HomeCameraLayout, rowWidth: number): number {
  if (layout === 'single') return 1;
  if (layout === 'three' && rowWidth >= 1080) return 3;
  return rowWidth >= 660 ? 2 : 1;
}

export interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
}

export interface HomeCameraRowMetrics {
  document: { scrollWidth: number; clientWidth: number };
  /** Home elements that reach past .pm-main's visible edge (it clips, so they'd be cut). */
  pastMainEdge: string[];
  mainContent: { left: number; right: number };
  frame: { width: number; wide: boolean };
  home: Box;
  greeting: Box;
  argus: Box;
  row: Box;
  grid: { columns: number; layout: string | null; count: string | null };
  tiles: {
    label: string | null;
    card: Box;
    location: Box | null;
    activity: Box | null;
  }[];
}

/**
 * Reads the real Home layout: the frame, the 780px column, the camera row and every
 * tile's lower-left room label and activity pill.
 */
export function measureHomeCameraRow(page: Page): Promise<HomeCameraRowMetrics> {
  return page.evaluate(() => {
    const box = (el: Element | null) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width };
    };
    const must = (selector: string) => {
      const el = document.querySelector(selector);
      if (!el) throw new Error(`Home is missing ${selector}`);
      return el;
    };
    const main = must('.pm-main') as HTMLElement;
    const frame = must('.pm-home-frame') as HTMLElement;
    const row = must('#cameras');
    const grid =
      row.querySelector('[data-e2e-camera-tiles] .cam-live-grid') ??
      row.querySelector('.cam-live-grid');
    const mainBox = main.getBoundingClientRect();
    const mainStyle = getComputedStyle(main);
    const visibleRight = mainBox.left + main.clientLeft + main.clientWidth;
    const pastMainEdge = [frame, ...frame.querySelectorAll('*')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.right > visibleRight + 0.5;
      })
      .slice(0, 5)
      .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 60)}`);
    return {
      document: {
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      },
      pastMainEdge,
      mainContent: {
        left: mainBox.left + main.clientLeft + parseFloat(mainStyle.paddingLeft),
        right: visibleRight - parseFloat(mainStyle.paddingRight),
      },
      frame: { width: frame.clientWidth, wide: frame.classList.contains('has-wide-cameras') },
      home: box(must('.pm-home'))!,
      greeting: box(must('.pm-home-hero .pm-page-head-title'))!,
      argus: box(must('.pm-home-hero .mate-search'))!,
      row: box(row)!,
      grid: {
        columns: grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 0,
        layout: grid?.getAttribute('data-home-layout') ?? null,
        count: grid?.getAttribute('data-home-count') ?? null,
      },
      tiles: [...(grid?.querySelectorAll(':scope > .cam-live-card') ?? [])].map((card) => ({
        label: card.getAttribute('aria-label'),
        card: box(card)!,
        location: box(card.querySelector('.cam-live-location')),
        activity: box(card.querySelector('.cam-live-activity')),
      })),
    };
  });
}

/** Layout boxes land on fractional pixels; a pixel either way is the same layout. */
function expectNear(actual: number, expected: number, message: string): void {
  expect(Math.abs(actual - expected), `${message}: ${actual} vs ${expected}`).toBeLessThanOrEqual(
    1,
  );
}

/** Screenshot the sidebar, greeting, cameras and Argus at the current width. */
export async function saveHomeShot(page: Page, path: string): Promise<void> {
  const viewport = page.viewportSize();
  if (!viewport) throw new Error('No viewport');
  // .pm-main scrolls on its own, so a page screenshot shows only what fits. Grow the
  // window to the bottom of the hero for the picture, then put it back.
  const heroBottom = await page.evaluate(() => {
    document.querySelector('.pm-main')?.scrollTo({ top: 0 });
    return document.querySelector('.pm-home-hero')?.getBoundingClientRect().bottom ?? 0;
  });
  const height = Math.max(viewport.height, Math.ceil(heroBottom + 24));
  if (height !== viewport.height) await page.setViewportSize({ width: viewport.width, height });
  await page.screenshot({
    path,
    clip: { x: 0, y: 0, width: viewport.width, height },
    animations: 'disabled',
  });
  if (height !== viewport.height) await page.setViewportSize(viewport);
}

/** Columns PM-643 asks for at each acceptance width (sidebar open, as Home first loads). */
function acceptanceColumns(width: number, count: number): number {
  if (width >= 1440) return homeCameraLayout(count) === 'three' ? 3 : count === 1 ? 1 : 2;
  if (width >= 768) return count === 1 ? 1 : 2;
  return 1;
}

/**
 * Everything PM-643 accepts for one width and camera count: the column count, no
 * sideways scroll, the camera row inside the main column, the greeting and Argus still
 * in the 780px column, and each tile's room label clear of its activity pill.
 */
export function expectHomeCameraRow(
  m: HomeCameraRowMetrics,
  { width, count }: { width: number; count: number },
): void {
  const layout = homeCameraLayout(count);
  if (!layout) throw new Error('Home draws no camera grid without cameras');
  const where = `${count} cameras at ${width}px`;

  expect(m.document.scrollWidth, `${where}: the page scrolls sideways`).toBeLessThanOrEqual(
    m.document.clientWidth,
  );
  expect(m.pastMainEdge, `${where}: Home content is cut off at the main column`).toEqual([]);
  expect(m.row.left, `${where}: camera row starts outside the main column`).toBeGreaterThanOrEqual(
    m.mainContent.left - 0.5,
  );
  expect(m.row.right, `${where}: camera row ends outside the main column`).toBeLessThanOrEqual(
    m.mainContent.right + 0.5,
  );

  // The one Home column is unchanged; only the camera row may leave it.
  expectNear(m.home.width, Math.min(780, m.frame.width), `${where}: Home column width`);
  for (const [name, part] of [
    ['greeting', m.greeting],
    ['Argus', m.argus],
  ] as const) {
    expect(part.left, `${where}: ${name} left of the Home column`).toBeGreaterThanOrEqual(
      m.home.left - 0.5,
    );
    expect(part.right, `${where}: ${name} right of the Home column`).toBeLessThanOrEqual(
      m.home.right + 0.5,
    );
  }

  expect(m.frame.wide, `${where}: frame marked for a wide camera row`).toBe(layout === 'three');
  const rowWidth =
    m.frame.wide && m.frame.width >= 1080 ? Math.min(1180, m.frame.width) : m.home.width;
  expectNear(m.row.width, rowWidth, `${where}: camera row width`);
  // Centred on the Home column, so the row and the greeting share one axis.
  expectNear(
    (m.row.left + m.row.right) / 2,
    (m.home.left + m.home.right) / 2,
    `${where}: camera row centre`,
  );

  expect(m.grid.layout, `${where}: grid layout`).toBe(layout);
  expect(m.grid.count, `${where}: grid count`).toBe(String(count));
  expect(m.grid.columns, `${where}: columns for a ${Math.round(m.row.width)}px row`).toBe(
    expectedHomeColumns(layout, m.row.width),
  );
  expect(m.grid.columns, `${where}: PM-643 acceptance columns`).toBe(
    acceptanceColumns(width, count),
  );

  expect(m.tiles, `${where}: tiles`).toHaveLength(count);
  for (const [index, tile] of m.tiles.entries()) {
    const name = `${where}, tile ${index + 1} (${tile.label})`;
    expect(tile.card.left, `${name} starts outside the row`).toBeGreaterThanOrEqual(
      m.row.left - 0.5,
    );
    expect(tile.card.right, `${name} ends outside the row`).toBeLessThanOrEqual(m.row.right + 0.5);
    expect(tile.location, `${name} has no room label`).not.toBeNull();
    expect(
      overlaps(tile.location, tile.activity),
      `${name}: room label and activity pill overlap`,
    ).toBe(false);
    expect(
      tile.location!.left - tile.card.left,
      `${name}: room label not in the lower left`,
    ).toBeLessThan(20);
  }
  // Three cameras in two columns: the last one takes the full row, never a lone half.
  if (count === 3 && m.grid.columns === 2) {
    expectNear(m.tiles[2]!.card.width, m.row.width, `${where}: last tile spans the row`);
  }
}

/** Two boxes share area (touching edges, within half a pixel, do not count). */
export function overlaps(a: Box | null, b: Box | null): boolean {
  if (!a || !b) return false;
  const slack = 0.5;
  return (
    a.left < b.right - slack &&
    b.left < a.right - slack &&
    a.top < b.bottom - slack &&
    b.top < a.bottom - slack
  );
}

const ROOMS = [
  'Kitchen',
  'Medication Storage Room',
  'Pantry',
  'Linen Closet',
  'Dry Storage',
  'Supply Room',
  'Laundry',
  'Front Desk',
  'Maintenance',
  'Break Room',
];
const ACTIVITY = [
  ['Bottled water', ' · Taken −2 · Pending review'],
  ['Nitrile exam gloves, large', ' · Added +1 · Counted'],
  ['Paper towels', ' · Taken −1 · Pending review'],
] as const;

/**
 * Home reads its cameras on the server, so a browser test cannot give the real page
 * more cameras. This draws `count` live tiles into the real camera section with the
 * markup the Home hub renders (`CameraLiveView` with `homeTile`), and marks the frame
 * as the page does for that many cameras (`homeCameraRowIsWide`). Every container,
 * width and rule around the tiles is the real page's.
 */
export async function drawHomeCameraTiles(page: Page, count: number): Promise<void> {
  const layout = homeCameraLayout(count);
  await page.evaluate(
    ({ count, layout, rooms, activity }) => {
      const row = document.querySelector('#cameras');
      const frame = document.querySelector('.pm-home-frame');
      if (!row || !frame) throw new Error('Home camera section not found');
      frame.classList.toggle('has-wide-cameras', layout === 'three');
      // The QA workspace's own camera content (an empty state, a plan notice or real
      // tiles) steps aside; the header with Settings stays.
      for (const child of [...row.children]) {
        if (child instanceof HTMLElement && !child.matches('.cam-page-header')) {
          child.style.display = 'none';
        }
      }
      row.querySelector('[data-e2e-camera-tiles]')?.remove();
      const el = (tag: string, className: string, text?: string) => {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text) node.textContent = text;
        return node;
      };
      const frameImage =
        'data:image/svg+xml,' +
        encodeURIComponent(
          '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="640" height="360" fill="#d9d4c7"/><rect x="40" y="250" width="560" height="10" fill="#8a7f6a"/><rect x="60" y="190" width="70" height="60" fill="#5bc0de"/><rect x="150" y="170" width="60" height="80" fill="#f0ad4e"/><rect x="230" y="200" width="90" height="50" fill="#5cb85c"/></svg>',
        );
      const gallery = el('section', 'cam-live-gallery');
      gallery.setAttribute('data-e2e-camera-tiles', '');
      gallery.setAttribute('aria-label', 'Room camera views');
      const grid = el('div', 'cam-live-grid');
      if (layout) grid.setAttribute('data-home-layout', layout);
      grid.setAttribute('data-home-count', String(count));
      for (let index = 0; index < count; index += 1) {
        const room = rooms[index % rooms.length]!;
        const card = el('section', 'cam-live-card is-thumbnail is-home-tile');
        card.setAttribute('aria-label', `${room} live view`);
        const isLast = index === count - 1;
        const picture = el(
          'div',
          `cam-live-picture ph-no-capture sentry-block${isLast ? ' has-add-camera' : ''}`,
        );
        const img = el('img', '') as HTMLImageElement;
        img.src = frameImage;
        img.alt = `Live view of ${room}`;
        picture.append(img);
        const status = el('span', 'cam-live-thumbnail-status');
        status.append(el('span', 'pm-pill is-pos', 'Live'));
        const trigger = el('button', 'cam-live-thumbnail-trigger');
        trigger.setAttribute('type', 'button');
        trigger.setAttribute('aria-label', `Enlarge ${room} live view`);
        trigger.append(el('span', 'cam-live-thumbnail-expand'));
        const overlay = el('div', 'cam-live-overlay-row');
        const location = el('div', 'cam-live-location');
        location.append(el('span', 'cam-live-location-room', room));
        const [product, rest] = activity[index % activity.length]!;
        const pill = el('span', 'cam-live-activity');
        pill.setAttribute('data-state', rest.includes('Pending') ? 'pending' : 'confirmed');
        pill.append(el('span', 'cam-live-activity-product', product), el('span', '', rest));
        overlay.append(location, pill);
        picture.append(status, trigger, overlay);
        if (isLast) {
          const add = el('a', 'cam-live-add', '+');
          add.setAttribute('href', '/camera/connect');
          add.setAttribute('aria-label', 'Add camera');
          picture.append(add);
        }
        const footer = el('div', 'cam-live-footer');
        footer.append(el('a', 'pm-teal-link', 'View room'));
        card.append(picture, footer);
        grid.append(card);
      }
      gallery.append(grid);
      row.querySelector('.cam-page-header')?.after(gallery);
    },
    { count, layout, rooms: ROOMS, activity: ACTIVITY },
  );
  await page.evaluate(() =>
    Promise.all(
      [...document.querySelectorAll<HTMLImageElement>('[data-e2e-camera-tiles] img')].map((img) =>
        img.decode().catch(() => undefined),
      ),
    ),
  );
}
