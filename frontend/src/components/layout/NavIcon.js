// Simple line icons for the sidebar, drawn on a 24-unit grid.
const PATHS = {
  groups:      'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  sessions:    'M4 5h16v14H4zM8 12l3 3 5-6',
  calendar:    'M4 6h16v14H4zM4 10h16M8 3v4M16 3v4',
  instructors: 'M2 9l10-5 10 5-10 5zM6 11v5c3 3 9 3 12 0v-5',
  list:        'M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01',
  person:      'M12 12a4 4 0 100-8 4 4 0 000 8zM4 21c0-5 16-5 16 0',
  money:       'M3 6h18v12H3zM12 15a3 3 0 100-6 3 3 0 000 6z',
  link:        'M10 14a4 4 0 006 0l3-3a4 4 0 00-6-6l-1 1M14 10a4 4 0 00-6 0l-3 3a4 4 0 006 6l1-1',
  clock:       'M12 7v5l3 2M12 21a9 9 0 100-18 9 9 0 000 18z',
  pen:         'M4 20l1-5L16 4l4 4L9 19zM14 6l4 4',
  phone:       'M5 4h4l2 5-3 2a11 11 0 005 5l2-3 5 2v4a1 1 0 01-1 1A16 16 0 014 5a1 1 0 011-1z',
  note:        'M6 3h9l4 4v14H6zM9 11h7M9 15h7',
  chart:       'M4 20h16M7 16v-5M12 16V5M17 16v-8',
  gear:        'M4 7h10M18 7h2M4 17h2M10 17h10M16 5v4M8 15v4',
  inbox:       'M4 13l3-8h10l3 8v6H4zM4 13h5l1 3h4l1-3h5',
};

export default function NavIcon({ name }) {
  return (
    <svg className="nav-icon" aria-hidden="true" width="18" height="18" viewBox="0 0 24 24"
      fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d={PATHS[name]} />
    </svg>
  );
}
