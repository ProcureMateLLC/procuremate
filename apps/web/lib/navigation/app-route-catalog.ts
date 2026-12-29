type AppRouteKind = 'primary' | 'workflow' | 'detail' | 'redirect';
type AppRole = 'staff' | 'admin';
type AppPlatform = 'web' | 'mobile';

export interface AppRouteEntry {
  route: string;
  kind: AppRouteKind;
  /** The visible product affordance that reaches this screen without typing a URL. */
  entry: string;
  roles: AppRole[];
  platforms: AppPlatform[];
}

const allRoles: AppRole[] = ['staff', 'admin'];
const webAndMobile: AppPlatform[] = ['web', 'mobile'];
const web: AppPlatform[] = ['web'];

/**
 * Durable reachability matrix for every authenticated web page. Adding a page
 * without recording its visible entry fails the filesystem-coupled test.
 */
export const APP_ROUTE_CATALOG: AppRouteEntry[] = [
  {
    route: '/dashboard',
    kind: 'primary',
    entry: 'Home sidebar item',
    roles: allRoles,
    platforms: webAndMobile,
  },
  {
    route: '/pilot',
    kind: 'workflow',
    entry: 'Home: View pilot activity',
    roles: ['admin'],
    platforms: web,
  },
  {
    route: '/inventory',
    kind: 'primary',
    entry: 'Inventory sidebar item',
    roles: allRoles,
    platforms: webAndMobile,
  },
  {
    route: '/buy',
    kind: 'primary',
    entry: 'Restock sidebar item',
    roles: allRoles,
    platforms: webAndMobile,
  },
  {
    route: '/timeline',
    kind: 'primary',
    entry: 'Activity sidebar item',
    roles: allRoles,
    platforms: webAndMobile,
  },
  {
    route: '/ai',
    kind: 'workflow',
    entry: 'Argus launcher and product guide',
    roles: allRoles,
    platforms: webAndMobile,
  },
  {
    route: '/camera',
    kind: 'redirect',
    entry: 'Redirects to Camera settings',
    roles: allRoles,
    platforms: webAndMobile,
  },
  {
    route: '/camera/connect',
    kind: 'workflow',
    entry: 'Cameras Add camera action and room camera actions',
    roles: ['admin'],
    platforms: web,
  },
  {
    route: '/camera/download',
    kind: 'redirect',
    entry: 'Redirects to the Desktop install page',
    roles: ['admin'],
    platforms: web,
  },
  {
    route: '/camera/[id]/starting-stock',
    kind: 'workflow',
    entry: 'Camera management menu: Confirm starting stock',
    roles: ['admin'],
    platforms: web,
  },
  {
    route: '/inventory/[id]',
    kind: 'detail',
    entry: 'Inventory item row',
    roles: allRoles,
    platforms: webAndMobile,
  },
  {
    route: '/inventory/[id]/edit',
    kind: 'detail',
    entry: 'Inventory item edit action',
    roles: ['admin'],
    platforms: web,
  },
  {
    route: '/inventory/review',
    kind: 'workflow',
    entry: 'Inventory camera-review pill, camera panels, and review notifications',
    roles: allRoles,
    platforms: web,
  },
  {
    route: '/inventory/import',
    kind: 'workflow',
    entry: 'Inventory + menu: Import or export',
    roles: ['admin'],
    platforms: web,
  },
  {
    route: '/inventory/new',
    kind: 'workflow',
    entry: 'Inventory + menu: Add item',
    roles: ['admin'],
    platforms: web,
  },
  {
    route: '/locations/[id]',
    kind: 'detail',
    entry: 'Inventory room card',
    roles: allRoles,
    platforms: webAndMobile,
  },
  {
    route: '/locations',
    kind: 'redirect',
    entry: 'Redirects to Inventory',
    roles: allRoles,
    platforms: web,
  },
  {
    route: '/requests',
    kind: 'workflow',
    entry: 'Home requests card and notifications',
    roles: allRoles,
    platforms: webAndMobile,
  },
  {
    route: '/receiving',
    kind: 'redirect',
    entry: 'Redirects to Restock: On the way',
    roles: allRoles,
    platforms: web,
  },
  {
    route: '/orders',
    kind: 'redirect',
    entry: 'Redirects to Restock: Orders',
    roles: allRoles,
    platforms: web,
  },
  {
    route: '/restock',
    kind: 'redirect',
    entry: 'Redirects to Restock',
    roles: allRoles,
    platforms: web,
  },
  {
    route: '/reports',
    kind: 'redirect',
    entry: 'Redirects to Activity: Reports',
    roles: allRoles,
    platforms: web,
  },
  {
    route: '/reports/usage',
    kind: 'detail',
    entry: 'Activity reports hub',
    roles: allRoles,
    platforms: webAndMobile,
  },
  {
    route: '/reports/savings',
    kind: 'detail',
    entry: 'Activity reports hub',
    roles: allRoles,
    platforms: webAndMobile,
  },
  {
    route: '/reports/spend',
    kind: 'detail',
    entry: 'Activity reports hub',
    roles: allRoles,
    platforms: webAndMobile,
  },
  {
    route: '/reports/suppliers',
    kind: 'detail',
    entry: 'Activity reports hub',
    roles: allRoles,
    platforms: webAndMobile,
  },
  {
    route: '/savings',
    kind: 'redirect',
    entry: 'Redirects to the Savings report',
    roles: allRoles,
    platforms: web,
  },
  {
    route: '/history',
    kind: 'redirect',
    entry: 'Redirects to Activity',
    roles: allRoles,
    platforms: web,
  },
  {
    route: '/settings',
    kind: 'workflow',
    entry: 'Account menu: Settings',
    roles: allRoles,
    platforms: webAndMobile,
  },
  {
    route: '/settings/ai-usage',
    kind: 'detail',
    entry: 'Account menu: AI credits and the app-shell 90% warning',
    // Every role: the page only requires a session, and staff see it read-only
    // (canAdminister decides canEdit, not access).
    roles: allRoles,
    platforms: web,
  },
  {
    route: '/settings/cameras',
    kind: 'detail',
    entry: 'Home camera overview Settings button and the camera status card',
    // Every role: the page only requires a session; canAdminister gates the
    // add and manage controls, not access.
    roles: allRoles,
    platforms: web,
  },
  {
    route: '/settings/notifications',
    kind: 'detail',
    entry: 'Settings navigation',
    roles: allRoles,
    platforms: webAndMobile,
  },
  {
    route: '/settings/purchasing',
    kind: 'detail',
    entry: 'Settings navigation',
    roles: ['admin'],
    platforms: web,
  },
  {
    route: '/settings/team',
    kind: 'detail',
    entry: 'Settings navigation',
    roles: ['admin'],
    platforms: webAndMobile,
  },
  {
    route: '/readme',
    kind: 'workflow',
    entry: 'Account menu: Help',
    roles: allRoles,
    platforms: web,
  },
] as const;
