/** PROOF OF CONCEPT — Solio's mark and name, as the guest map app shows them. */
import logo from "../assets/solio-logo.png";

/** The top bar's lockup. */
export function Brand({ sub }: { sub: string }) {
  return (
    <div className="brand">
      <img className="brand-mark" src={logo} alt="" />
      <h1 className="brand-text"><span className="brand-name">SOLIO</span><span className="brand-sub">{sub}</span></h1>
    </div>
  );
}

/** The green cover at the top of a sign-up or sign-in page. */
export function Cover({ title, lead }: { title: string; lead: string }) {
  return (
    <header className="cover">
      <img className="brand-mark big" src={logo} alt="" />
      <div className="cover-brand" aria-label="Solio Game Reserve">SOLIO</div>
      <h1>{title}</h1>
      <p>{lead}</p>
    </header>
  );
}
