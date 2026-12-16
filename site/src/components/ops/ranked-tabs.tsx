"use client";
import { useState } from "react";
import { RankList } from "./charts";

type Tab = { id: string; label: string; rows: { key: string; visitors: number }[] };

export function RankedTabs({ tabs }: { tabs: Tab[] }) {
  const [active, setActive] = useState(tabs[0]?.id);
  const tab = tabs.find((t) => t.id === active) ?? tabs[0];
  return <section className="ops-panel">
    <div className="ops-card-head">
      <div className="ops-tabs" role="tablist" aria-label="Traffic breakdown">
        {tabs.map((t) => <button key={t.id} type="button" role="tab" id={`tab-${t.id}`} aria-selected={t.id === tab.id} aria-controls="ops-tabpanel" onClick={() => setActive(t.id)}>{t.label}</button>)}
      </div>
      <small>Visitor-days</small>
    </div>
    <div id="ops-tabpanel" role="tabpanel" aria-labelledby={`tab-${tab.id}`}><RankList rows={tab.rows} field="visitors" /></div>
  </section>;
}
