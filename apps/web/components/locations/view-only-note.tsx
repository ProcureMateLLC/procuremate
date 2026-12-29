/**
 * Calm "you have view-only access" note for staff on Locations surfaces. Staff
 * intentionally can't add/edit buildings or rooms (`canManage = role !== 'staff'`),
 * but hiding the controls with no explanation is a dead end — so we tell them why
 * the actions are missing and exactly what to do next (ask an owner or manager for
 * Manager access). One shared component so the list page and room detail read
 * identically. Styling lives in `design.css` (`.pm-viewonly-note`).
 */
export function ViewOnlyNote({ scope }: { scope: 'locations' | 'room' }) {
  const what =
    scope === 'room' ? 'edit this room or its target levels' : 'add or edit buildings and rooms';
  return (
    <div className="pm-viewonly-note" role="note">
      <svg
        aria-hidden
        width="16"
        height="16"
        viewBox="0 0 256 256"
        fill="currentColor"
        className="pm-viewonly-note-icon"
      >
        <path d="M128,24A104,104,0,1,0,232,128,104.11,104.11,0,0,0,128,24Zm12,144a12,12,0,0,1-12,12,8,8,0,0,1-8-8V128a8,8,0,0,1,0-16,16,16,0,0,1,16,16Zm-16-52a12,12,0,1,1,12-12A12,12,0,0,1,124,116Z" />
      </svg>
      <p>
        You have <strong>view-only</strong> access. Ask an owner or manager to make you a{' '}
        <strong>Manager</strong> to {what}.
      </p>
    </div>
  );
}
