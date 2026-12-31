import type { Metadata } from "next";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = { title: `Credits · ${BRAND}`, description: `The job lists ${BRAND} uses.` };

const MIT = [
  "Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the \"Software\"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:",
  "The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.",
  "THE SOFTWARE IS PROVIDED \"AS IS\", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.",
];

const outside = (href: string, label: string) => <a href={href} target="_blank" rel="noreferrer">{label}</a>;

export default function Credits() {
  return <div className="container page doc-page">
    <article className="panel doc">
      <h1>Credits</h1>
      <p>{BRAND} reads company job boards directly. Other jobs come from these lists. Thank you to the people who keep them. They don’t run or endorse {BRAND}.</p>
      <ul>
        <li>SimplifyJobs: {outside("https://github.com/SimplifyJobs/Summer2027-Internships", "internships")} and {outside("https://github.com/SimplifyJobs/New-Grad-Positions", "new grad roles")}</li>
        <li>vanshb03: {outside("https://github.com/vanshb03/Summer2027-Internships", "internships")} and {outside("https://github.com/vanshb03/New-Grad-2027", "new grad roles")}</li>
        <li>HackedRico: {outside("https://github.com/HackedRico/2027-cyber-jobs", "cybersecurity jobs")}</li>
        <li>Jobright: {outside("https://github.com/jobright-ai", "internship lists")}</li>
        <li>USAJOBS: {outside("https://www.usajobs.gov", "federal jobs")}</li>
      </ul>

      <h2>Licenses</h2>
      <p>The vanshb03 and HackedRico lists use the MIT License.</p>
      <p>Copyright (c) 2025 Vansh Bataviya<br />Copyright (c) 2026 HackedRico</p>
      {MIT.map(paragraph => <p key={paragraph}>{paragraph}</p>)}
    </article>
  </div>;
}
