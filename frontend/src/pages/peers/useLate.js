// The late-note report. It reads InSync live, so it loads on its own and never holds up a page.
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../utils/api';

export default function useLate(enabled) {
  const [late, setLate] = useState({ data: null, error: null, busy: false });
  const reload = useCallback(async (fresh = false) => {
    setLate(l => ({ ...l, busy: true, error: null }));
    try { setLate({ data: await api.get(`/ps/late-notes${fresh ? '?fresh=1' : ''}`), error: null, busy: false }); }
    catch (ex) { setLate({ data: null, error: ex.message, busy: false }); }
  }, []);
  useEffect(() => { if (enabled) reload(); }, [enabled, reload]);
  return [late, reload];
}

export const uncheckedPeers = late => (late.data ? late.data.peers.filter(p => p.state !== 'linked') : []);
