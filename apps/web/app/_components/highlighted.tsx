import type { SearchHit } from '../../lib/search';

/** Server-made highlight pieces as text with <mark> for the matches (no HTML travels from the server). */
export function Highlighted({ parts }: { parts: SearchHit['title'] }) {
  return (
    <>
      {parts.map((p, i) => (p.match
        ? <mark key={i} className="rounded-sm bg-accent-soft px-0.5 text-fg">{p.text}</mark>
        : <span key={i}>{p.text}</span>))}
    </>
  );
}
