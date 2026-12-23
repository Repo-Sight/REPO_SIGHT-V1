import catalog from "../content/plans.json";

/** Home page summary of the plans: price and daily scans, with one way through to the full page. */
export function PlanTeaser() {
  return (
    <div className="space-y-4">
      <h2 id="plans-title" className="text-2xl font-bold tracking-tight">
        Every metric is free. Pay only for higher limits.
      </h2>
      <ul className="rs-teaser" aria-labelledby="plans-title">
        {catalog.map((p) => (
          <li key={p.id}>
            <span className="font-semibold">{p.name}</span>
            <span className="text-2xl font-bold tabular-nums">₹{p.priceInr}</span>
            <span className="text-sm text-muted">
              {p.priceInr ? "a month, " : ""}
              {p.scansPerDay} {p.scansPerDay === 1 ? "scan" : "scans"} a day
            </span>
          </li>
        ))}
      </ul>
      <a href="/pricing.html" className="rs-btn">
        See plans and subscribe
      </a>
    </div>
  );
}
