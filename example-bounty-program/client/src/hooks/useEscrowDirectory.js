import { useEffect, useState } from 'react';
import { apiService } from '../services/api';

// GET /api/escrows, fetched once per page load and shared by every component that asks
// (the footer's contract menu, the header, the retired-escrow notices).
let pending = null;

export function loadEscrowDirectory() {
  if (!pending) {
    pending = apiService.getEscrows().catch(() => {
      // An older server has no such route, and a failed read must not break the page: the site
      // then shows its one escrow, as before.
      pending = null;
      return null;
    });
  }
  return pending;
}

/** The directory, or null until it has loaded (and when the server has none). */
export function useEscrowDirectory() {
  const [directory, setDirectory] = useState(null);
  useEffect(() => {
    let live = true;
    loadEscrowDirectory().then((d) => { if (live) setDirectory(d && d.success !== false ? d : null); });
    return () => { live = false; };
  }, []);
  return directory;
}
