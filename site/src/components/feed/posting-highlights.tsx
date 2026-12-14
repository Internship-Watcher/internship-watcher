"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { payPreview, roleHighlights, type Excerpt, type HighlightKind } from "@/lib/role-highlights";

type Props = { text: string; onPay: (pay: string | null) => void };

export function PostingHighlights({ text, onPay }: Props) {
  const highlights = useMemo(() => roleHighlights(text), [text]);
  const [selected, setSelected] = useState<Excerpt | null>(null);
  const mark = useRef<HTMLElement>(null);
  const origin = useRef<HTMLButtonElement>(null);
  const kinds = Object.keys(highlights) as HighlightKind[];

  useEffect(() => {
    onPay(payPreview(highlights.Pay));
  }, [highlights, onPay]);

  useEffect(() => {
    if (selected && mark.current) {
      mark.current.focus({ preventScroll: true });
      mark.current.scrollIntoView({ block: "center" });
    }
  }, [selected]);

  function jump(quote: Excerpt, button: HTMLButtonElement) {
    origin.current = button;
    setSelected({ ...quote });
  }

  return <>
    {kinds.some(kind => highlights[kind].length) && <section className="posting-highlights" aria-label="Posting highlights">
      <h3>Pay and eligibility</h3>
      <p>Choose an excerpt to see it in context.</p>
      <dl>{kinds.map(kind => {
        const quotes = highlights[kind];
        return <div key={kind}>
          <dt>{kind}</dt>
          <dd>
            {!quotes.length && <span className="muted">No match found</span>}
            {quotes.map(quote => <button className="posting-quote" type="button" key={quote.start}
              onClick={event => jump(quote, event.currentTarget)}>
              <span>{quote.text}</span><span aria-hidden="true">↓</span>
            </button>)}
          </dd>
        </div>;
      })}</dl>
    </section>}
    <h3>Job description</h3>
    <div className="detail-text">
      {selected ? <>{text.slice(0, selected.start)}<mark tabIndex={-1} ref={mark}>{selected.text}</mark>{text.slice(selected.start + selected.text.length)}</> : text}
    </div>
    {selected && <button type="button" className="back-to-quote" onClick={() => {
      setSelected(null);
      origin.current?.focus();
      origin.current?.scrollIntoView({ block: "center" });
    }}>↑ Back to highlights</button>}
  </>;
}
