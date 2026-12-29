import { SymbolView } from 'expo-symbols';

const symbols = {
  home: { ios: 'house', android: 'home' },
  track: { ios: 'shippingbox', android: 'inventory_2' },
  scan: { ios: 'viewfinder', android: 'document_scanner' },
  buy: { ios: 'cart', android: 'shopping_cart' },
  billing: { ios: 'creditcard', android: 'credit_card' },
  team: { ios: 'person.2', android: 'group' },
  download: { ios: 'arrow.down.circle', android: 'download' },
  more: { ios: 'ellipsis', android: 'more_horiz' },
  chevron: { ios: 'chevron.right', android: 'chevron_right' },
  bell: { ios: 'bell', android: 'notifications' },
  profile: { ios: 'person.crop.circle', android: 'account_circle' },
  settings: { ios: 'gearshape', android: 'settings' },
  argus: { ios: 'bubble.left.and.bubble.right', android: 'chat_bubble' },
  requests: { ios: 'list.clipboard', android: 'assignment' },
  receiving: { ios: 'shippingbox', android: 'inventory_2' },
  invoices: { ios: 'doc.text', android: 'receipt_long' },
  timeline: { ios: 'clock.arrow.circlepath', android: 'history' },
  move: { ios: 'arrow.left.arrow.right', android: 'swap_horiz' },
  reports: { ios: 'chart.bar', android: 'bar_chart' },
  cameras: { ios: 'camera', android: 'photo_camera' },
  help: { ios: 'questionmark.circle', android: 'help_outline' },
  locations: { ios: 'building.2', android: 'apartment' },
} as const;

export type IconName = keyof typeof symbols;

/** Decorative native symbols; the enclosing control owns its accessible label. */
export function Icon({
  name,
  color,
  size = 24,
}: Readonly<{
  name: IconName;
  color: string;
  size?: number;
}>) {
  return (
    <SymbolView
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      name={symbols[name]}
      size={size}
      style={{ width: size, height: size }}
      tintColor={color}
      weight="medium"
    />
  );
}
