import { useId } from "react";

/** Contour lines follow the same ridges as the brand mark. */
export function Horizon() {
  const id = useId();
  return <svg className="horizon" aria-hidden="true" viewBox="0 0 600 120" fill="none">
    <defs>
      <linearGradient id={id} x2="0" y2="1">
        <stop stopColor="#ffc478" /><stop offset="1" stopColor="#ff591e" />
      </linearGradient>
    </defs>
    <circle cx="395" cy="63" r="47" fill={`url(#${id})`} />
    <path d="M158 42h8m-4-4v8m132-24h6m-3-3v6m224 2h10m-5-5v10M234 54h5m-2-3v6" stroke="currentColor" />
    {Array.from({ length: 24 }, (_, i) => <path key={i}
      d={`M0 ${85+i} C110 ${118-i},160 ${28+i*5},260 ${69+i*2} S400 ${47+i*4},490 ${42+i*3} S575 ${96-i},620 ${72+i*2} V160 H0Z`}
      fill="var(--bg)" stroke="currentColor" strokeOpacity={0.92-i*.033} />)}
    {Array.from({ length: 14 }, (_, i) => <path key={i}
      d={`M30 ${116+i} C130 ${100+i},215 ${124-i},308 ${74+i*4} S452 ${138-i},612 ${64+i*4} V160 H30Z`}
      fill="var(--bg)" stroke="currentColor" strokeOpacity={0.96-i*.065} />)}
  </svg>;
}
