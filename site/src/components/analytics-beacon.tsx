'use client';

import { useEffect } from 'react';
import { usePathname } from 'next/navigation';

export function AnalyticsBeacon() {
  const path = usePathname();
  useEffect(() => {
    if (!path || navigator.doNotTrack === '1') return;
    navigator.sendBeacon('/api/collect', new Blob([JSON.stringify({ path, referrer: document.referrer })], { type: 'application/json' }));
  }, [path]);
  return null;
}
