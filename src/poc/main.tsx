/**
 * PROOF OF CONCEPT — entry for poc.html (dev only; vite builds index.html alone).
 *   poc.html              choose a side
 *   poc.html?as=guest     a guest's phone        (&seat=2 for a second guest on the same computer)
 *   poc.html?as=staff     staff console, phone-sized on a phone; the wall screen is the "wall" account
 */
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import Guest from "./Guest";
import Staff from "./Staff";
import { Cover } from "./Brand";
import "../fonts.css";
import "../demo/ops-demo.css";
import "./poc.css";

const q = new URLSearchParams(location.search);
const as = q.get("as");
const seat = `${as}${q.get("seat") ?? ""}`;

function Choose() {
  return (
    <div className="g g-form">
      <Cover title="Proof of concept" lead="Real sign-ins against a server on this computer. Nothing here is live." />
      <div className="choices">
        <a className="btn big primary" href="?as=guest">A guest's phone</a>
        <a className="btn big" href="?as=guest&seat=2">A second guest</a>
        <a className="btn big" href="?as=staff">Staff: console, phone or wall screen</a>
        <a className="btn big" href="?as=staff&seat=2">A second member of staff</a>
      </div>
      <p className="faint">Open the guest and staff pages in separate windows. Each keeps its own sign-in.</p>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>{as === "guest" ? <Guest seat={seat} /> : as === "staff" ? <Staff seat={seat} /> : <Choose />}</StrictMode>,
);
