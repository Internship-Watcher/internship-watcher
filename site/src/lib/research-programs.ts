export type ResearchProgram = {
  name: string;
  host: string;
  url: string;
  /** When applications close, with the program's own time zone. */
  closes: string;
  /** How the program states that time, when it gives one. */
  time?: string;
  /** When recommendation letters are due, when the program says. */
  letters?: string;
  who: string;
  citizenship: string;
  support: string;
  place: string;
  dates?: string;
  note?: string;
};

// Undergraduate programs that take students from other schools. Every deadline was read on the program's own
// page on the date below. Leave out what a page doesn't say, and recheck the list each December.
export const RESEARCH_CHECKED = "2026-12-31";

const US = "US citizens and permanent residents";
const US_SCHOOLS = "Students at US schools, including international students";

export const RESEARCH_PROGRAMS: ResearchProgram[] = [
  { name: "Science Undergraduate Laboratory Internships (SULI)", host: "US Department of Energy", url: "https://science.osti.gov/wdts/suli",
    closes: "2027-01-06T17:00:00-05:00", time: "5 PM ET", letters: "2027-01-06", who: "Full-time undergraduates and recent graduates with a 3.0 GPA",
    citizenship: US, support: "$650 a week, one round trip, and a housing allowance at some labs", place: "National labs across the US" },
  { name: "Community College Internships (CCI)", host: "US Department of Energy", url: "https://science.osti.gov/wdts/cci",
    closes: "2027-01-06T17:00:00-05:00", time: "5 PM ET", letters: "2027-01-06", who: "Community college students",
    citizenship: US, support: "Paid", place: "National labs across the US" },
  { name: "WAVE Fellows", host: "Caltech", url: "https://sfp.caltech.edu/undergraduate-research/programs/wavefellows/application_information",
    closes: "2027-01-08T23:59:59-08:00", letters: "2027-01-08", who: "Sophomores, juniors and non-graduating seniors with a 3.4 GPA",
    citizenship: "US citizens, permanent residents and DACA recipients", support: "$8,354 plus $2,000 for on-campus housing", place: "Pasadena, CA", dates: "Jun 14 – Aug 20" },
  { name: "Broad Summer Research Program", host: "Broad Institute", url: "https://www.broadinstitute.org/bsrp/broad-summer-research-program-bsrp",
    closes: "2027-01-10T23:59:59-05:00", time: "11:59 PM ET", who: "Undergraduates; check the graduation dates it accepts",
    citizenship: "See the program page", support: "$5,400, housing and travel to Boston", place: "Cambridge, MA" },
  { name: "AFRL Scholars", host: "Air Force Research Laboratory", url: "https://afrlscholars.usra.edu/",
    closes: "2027-01-11T23:59:59-06:00", who: "Undergraduates, 16 or older",
    citizenship: "US citizens", support: "Paid", place: "Air Force and Space Force sites across the US" },
  { name: "Undergraduate Complexity Research", host: "Santa Fe Institute", url: "https://www.santafe.edu/engage/learn/programs/undergraduate-complexity-research",
    closes: "2027-01-13T16:00:00-07:00", time: "4 PM MT", who: "Undergraduates in sciences, social sciences and math",
    citizenship: "See the program page", support: "$7,000, housing and meals", place: "Santa Fe, NM", dates: "May 30 – Aug 7" },
  { name: "Complex Materials REU", host: "Princeton University", url: "https://pccm.princeton.edu/application-process-0",
    closes: "2027-01-15T23:59:59-05:00", who: "Undergraduates", citizenship: US, support: "See the program page", place: "Princeton, NJ", dates: "Jun 1 – Jul 30" },
  { name: "PSI Start", host: "Perimeter Institute", url: "https://perimeterinstitute.ca/undergraduate-summer-programs",
    closes: "2027-01-17T23:59:59-05:00", who: "Undergraduates in theoretical physics", citizenship: "Students from any country",
    support: "Paid research internship", place: "Waterloo, Canada", dates: "Up to 15 weeks, May 3 – Aug 20" },
  { name: "MIT Summer Research Program (MSRP)", host: "MIT", url: "https://oge.mit.edu/msrp/application/",
    closes: "2027-01-19T23:59:59-05:00", time: "11:59 PM ET", letters: "2027-01-19", who: "Undergraduates interested in graduate school",
    citizenship: "US citizens, permanent residents, DACA recipients, and international students with work authorization",
    support: "See the program page", place: "Cambridge, MA" },
  { name: "SIParCS internships", host: "NSF NCAR", url: "https://www.cisl.ucar.edu/outreach/internships/how_to_apply",
    closes: "2027-01-19T17:00:00-07:00", time: "5 PM MT", who: "Undergraduates who have finished sophomore year",
    citizenship: US_SCHOOLS, support: "$23.41 an hour, housing and travel", place: "Boulder, CO", dates: "May 17 – Jul 30" },
  { name: "Robotics Institute Summer Scholars (RISS)", host: "Carnegie Mellon", url: "https://riss.ri.cmu.edu/apply/",
    closes: "2027-01-20T15:00:00-05:00", time: "3 PM ET", who: "Undergraduates with two semesters done and one left",
    citizenship: "See the program page. International students need a partner school", support: "See the program page", place: "Pittsburgh, PA", dates: "Jun 1 – Aug 6" },
  { name: "Human-Computer Interaction Summer Research", host: "Carnegie Mellon", url: "https://www.hcii.cmu.edu/summer-research-program/faq",
    closes: "2027-01-20T23:59:59-05:00", time: "11:59 PM ET", who: "Undergraduates in any major",
    citizenship: "Students from any country. US citizens and residents get priority", support: "See the program page", place: "Pittsburgh, PA" },
  { name: "CERN Summer Student Programme", host: "CERN", url: "https://careers.cern/jobs/cern-summer-student-programme-2026-member-and-non-member-state/",
    closes: "2027-01-21T23:59:00+01:00", time: "11:59 PM Geneva time", who: "Students in physics, computing, engineering and math; check the years of study it requires",
    citizenship: "Students from any country", support: "94 CHF a day and help with travel", place: "Geneva, Switzerland", dates: "From Jun 14" },
  { name: "Summer Undergraduate Research Fellowship (SURF)", host: "NIST", url: "https://www.nist.gov/surf",
    closes: "2027-01-26T23:59:59-05:00", time: "11:59 PM ET", letters: "2027-01-29", who: "Full-time undergraduates at US schools",
    citizenship: US, support: "$710 a week, up to $4,500 for housing and $500 for travel", place: "Gaithersburg, MD or Boulder, CO", note: "Each site takes its own application." },
  { name: "Software Engineering REU (REUSE)", host: "Carnegie Mellon", url: "https://www.cmu.edu/scs/s3d/reuse/",
    closes: "2027-01-28T23:59:59-05:00", time: "11:59 PM ET", who: "Undergraduates. First and second years are encouraged",
    citizenship: US_SCHOOLS, support: "$7,000, $1,400 for meals, housing and travel", place: "Pittsburgh, PA", dates: "Jun 1 – Aug 6" },
  { name: "Pathways to Computing Internship Program", host: "Oak Ridge National Laboratory", url: "https://www.zintellect.com/Opportunity/Details/ORNL-PCIP-2027",
    closes: "2027-01-29T17:00:00-05:00", time: "5 PM ET", letters: "2027-01-29", who: "Undergraduates in computing and related fields",
    citizenship: "See the program page", support: "$750 a week, housing help, up to $1,000 for travel", place: "Oak Ridge, TN", dates: "Jun 1 – Aug 6" },
  { name: "Space Astronomy Summer Program", host: "Space Telescope Science Institute", url: "https://www.stsci.edu/opportunities/space-astronomy-summer-program/application-information",
    closes: "2027-01-31T23:59:59-05:00", who: "Undergraduates", citizenship: "Students from any country",
    support: "About $880 a week, with housing and travel help", place: "Baltimore, MD", dates: "Jun 1 – Jul 30", note: "Applications open January 1." },
  { name: "DESY Summer Student Programme", host: "DESY", url: "https://summerstudents.desy.de/",
    closes: "2027-01-31T23:59:59+01:00", letters: "2027-02-16", who: "Physics and related students; check the years of study it requires",
    citizenship: "See the program page", support: "See the program page", place: "Hamburg or Zeuthen, Germany", dates: "Jul 20 – Sep 9" },
  { name: "Engineering SURF", host: "Stanford University", url: "https://engineering.stanford.edu/SURF",
    closes: "2027-02-01T23:59:59-08:00", time: "11:59 PM PT", who: "Rising juniors and non-graduating seniors",
    citizenship: "See the program page", support: "$6,000, housing, meals and travel", place: "Stanford, CA", dates: "Jun 19 – Aug 14" },
  { name: "Haystack Observatory REU", host: "MIT", url: "https://www.haystack.mit.edu/haystack-public-outreach/research-experiences-for-undergraduates-reu/",
    closes: "2027-02-01T23:59:59-05:00", who: "Undergraduates who won't have graduated by June", citizenship: US,
    support: "$620 a week and housing", place: "Westford, MA", dates: "Jun 1 – Aug 7", note: "Depends on NSF funding." },
  { name: "Summer Student Fellowship", host: "Woods Hole Oceanographic Institution", url: "https://www.whoi.edu/what-we-do/educate/undergraduate-programs/summer-student-fellowship/",
    closes: "2027-02-01T23:59:59-05:00", who: "Undergraduates; check the year it requires", citizenship: "See the program page",
    support: "See the program page", place: "Woods Hole, MA" },
  { name: "Research in Industrial Projects for Students (RIPS)", host: "UCLA IPAM", url: "https://www.ipam.ucla.edu/programs/student-research-programs/research-in-industrial-projects-for-students-rips-2027-los-angeles/",
    closes: "2027-02-08T23:59:59-08:00", letters: "2027-02-08", who: "Undergraduates and graduating seniors, 18 or older",
    citizenship: US_SCHOOLS, support: "Stipend, travel, housing and meals", place: "Los Angeles, CA", dates: "Jun 21 – Aug 20" },
  { name: "SUPREME and CNF REU", host: "Cornell University", url: "https://supreme.cornell.edu/reu-site-summer-at-supreme/",
    closes: "2027-02-15T23:59:59-05:00", who: "Undergraduates who aren't graduating", citizenship: US,
    support: "$7,000, housing and travel", place: "Ithaca, NY", dates: "From Jun 1, 10 weeks" },
  { name: "Summer Undergraduate Research in Engineering (SURE)", host: "Georgia Tech", url: "https://sure.gatech.edu/",
    closes: "2027-02-15T23:59:59-05:00", letters: "2027-02-15", who: "Undergraduates with junior standing and a 2.75 GPA", citizenship: US,
    support: "$6,000", place: "Atlanta, GA", dates: "May 23 – Jul 30" },
  { name: "Summer Undergraduate Research Fellowships (SURF)", host: "Caltech", url: "https://sfp.caltech.edu/undergraduate-research/programs/surf/application_information",
    closes: "2027-02-22T23:59:59-08:00", letters: "2027-02-22", who: "Undergraduates who have already found a Caltech mentor",
    citizenship: "See the program page", support: "Paid fellowship", place: "Pasadena, CA" },
  { name: "Research Student Internships", host: "Oak Ridge National Laboratory", url: "https://www.zintellect.com/Opportunity/Details/ORNL-RSI-Summer-2027",
    closes: "2027-02-25T23:59:59-05:00", time: "11:59 PM ET", who: "Undergraduates with a 3.0 GPA", citizenship: US,
    support: "$750 a week, $250 a week for housing, up to $1,000 for travel", place: "Oak Ridge, TN" },
  { name: "NASA internships", host: "NASA", url: "https://www.nasa.gov/learning-resources/nasa-internship-programs/",
    closes: "2027-03-01T23:59:59-05:00", time: "11:59 PM ET", who: "Students with a 3.0 GPA", citizenship: "US citizens",
    support: "Most interns are paid", place: "NASA centers across the US" },
  { name: "Distributed Research Experiences for Undergraduates (DREU)", host: "CRA-WP", url: "https://cra.org/cra-wp/dreu/",
    closes: "2027-03-01T23:59:59-05:00", who: "Undergraduates in computing. No research experience needed", citizenship: US,
    support: "$9,000 and up to $1,000 for relocation", place: "Universities across the US", dates: "Jun 7 – Aug 13", note: "Depends on funding." },
  { name: "JPL Summer Internship Program", host: "NASA Jet Propulsion Laboratory", url: "https://www.jpl.nasa.gov/edu/internships/apply/jpl-summer-internship-program",
    closes: "2027-03-12T17:00:00-08:00", time: "5 PM PT", who: "Undergraduates in STEM", citizenship: US,
    support: "Paid, with housing and travel help beyond 50 miles", place: "Pasadena, CA", dates: "At least 10 weeks" },
  { name: "Summer internships", host: "Sandia National Laboratories", url: "https://www.sandia.gov/careers/career-possibilities/students-and-postdocs/internships-co-ops/",
    closes: "2027-03-15T23:59:59-06:00", time: "11:59 PM", who: "Full-time students, 16 or older", citizenship: "US citizens for most roles",
    support: "Paid", place: "Albuquerque, NM or Livermore, CA", note: "Each opening is posted separately and can close sooner." },
];

const DAY = 86_400_000;
const dayName = (day: string) => new Date(day + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** Open programs, soonest deadline first, with the wording the page shows. */
export function openPrograms(now: number, programs = RESEARCH_PROGRAMS) {
  return programs.filter(program => Date.parse(program.closes) > now)
    .sort((a, b) => Date.parse(a.closes) - Date.parse(b.closes) || a.name.localeCompare(b.name))
    .map(program => {
      const day = program.closes.slice(0, 10);
      const days = Math.floor((Date.parse(program.closes) - now) / DAY);
      const letters = !program.letters ? null : program.letters === day ? "Letters are due by then too" : `Letters due ${dayName(program.letters)}`;
      return { ...program, due: dayName(day) + (program.time ? `, ${program.time}` : ""), letters,
        left: days > 14 ? null : days < 1 ? "Closes within a day" : `${days} ${days === 1 ? "day" : "days"} left` };
    });
}

export const checkedOn = `${dayName(RESEARCH_CHECKED)}, ${RESEARCH_CHECKED.slice(0, 4)}`;
