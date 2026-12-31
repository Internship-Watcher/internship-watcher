import type { Metadata } from "next";
import { BRAND } from "@/lib/brand";
import { checkedOn, openPrograms } from "@/lib/research-programs";

export const metadata: Metadata = { title: `Research programs · ${BRAND}`,
  description: "Summer research programs for undergraduates, soonest deadline first." };

export default function Research() {
  const programs = openPrograms(Date.now());
  return <div className="container page research-page">
    <h1>Summer research programs</h1>
    <p className="research-intro">For undergraduates at any school, soonest deadline first. We last checked the deadlines on {checkedOn}. Programs can change them, so confirm on the program’s page before you apply.</p>
    {programs.length ? <ul className="panel research-list">
      {programs.map(program => <li className="research-item" key={program.url}>
        <div className="research-top">
          <div>
            <h2><a href={program.url} target="_blank" rel="noopener noreferrer">{program.name}</a></h2>
            <p className="research-host">{program.host} · {program.place}</p>
          </div>
          <p className="research-due">Due {program.due}{program.left && <span className="research-left">{program.left}</span>}</p>
        </div>
        <dl className="research-facts">
          <dt>Who</dt><dd>{program.who}</dd>
          <dt>Citizenship</dt><dd>{program.citizenship}</dd>
          <dt>Support</dt><dd>{program.support}</dd>
          {program.dates && <><dt>Dates</dt><dd>{program.dates}</dd></>}
          {(program.letters || program.note) && <><dt>Note</dt><dd>{[program.letters && program.letters + ".", program.note].filter(Boolean).join(" ")}</dd></>}
        </dl>
      </li>)}
    </ul> : <p className="panel feed-empty">No programs are open right now. Most post their dates between October and December.</p>}
  </div>;
}
