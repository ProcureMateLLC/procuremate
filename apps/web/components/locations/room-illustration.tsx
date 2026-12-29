/** Decorative wayfinding only; the room name remains its authoritative identity. */
export function RoomIllustration({ name }: { name: string }) {
  const label = name.toLowerCase();
  const drawing = /kitchen|pantry|food/.test(label) ? (
    <>
      <path d="M10 27h44v27H10zM10 35h44M35 27v27M19 41h6M43 41h5M16 26v-9h14v9M40 26v-8c0-6 9-6 9 0M16 58v-4m33 4v-4" />
      <path d="M20 16v-5m6 5v-5" />
    </>
  ) : /linen|towel/.test(label) ? (
    <>
      <path d="M12 17h40v38H12zM12 38h40M15 55v4m34-4v4" />
      <rect x="19" y="21" width="26" height="7" rx="3" />
      <rect x="19" y="29" width="26" height="7" rx="3" />
      <rect x="19" y="43" width="26" height="7" rx="3" />
    </>
  ) : label.includes('laundry') ? (
    <>
      <rect x="14" y="10" width="36" height="46" rx="4" />
      <path d="M14 22h36M20 16h7m16 0h1" />
      <circle cx="32" cy="38" r="11" />
      <path d="M21 38c8-6 12 6 22 0" />
    </>
  ) : /activity|office|meeting/.test(label) ? (
    <>
      <path d="M11 32h43v7H11zM17 39v18m31-18v18M15 17h13v15H15zM16 23h11M36 32V19m0 6c-8 0-10-6-8-10 6 0 9 4 8 10m0-5c0-7 5-10 9-9 1 6-3 10-9 9" />
      <circle cx="47" cy="27" r="4" />
    </>
  ) : (
    <>
      <path d="M12 8v49m40-49v49M12 24h40M12 43h40M12 55h40" />
      <rect x="17" y="11" width="12" height="13" rx="2" />
      <rect x="35" y="14" width="11" height="10" rx="2" />
      <path d="M17 31h14v12H17zM37 30h9v13h-9zM23 31v5m19-6v6" />
    </>
  );
  return (
    <span className="loc-room-art" aria-hidden>
      <svg
        viewBox="0 0 64 64"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {drawing}
      </svg>
    </span>
  );
}
