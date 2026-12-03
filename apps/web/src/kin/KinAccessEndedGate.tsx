import { useState } from "react";
import { Button } from "../components/ui/button";
import { StandalonePage, StandalonePageHeader } from "../components/ui/standalone-page";
import { peekPairingTokenFromUrl } from "../environments/primary";
import { kinAccessEnded, wasKinTeammate } from "./kinTeammateMark";

/** A Kin teammate whose session ended hears that, and whom to ask, before any pairing form. */
export function KinAccessEndedGate(props: { readonly children: React.ReactNode }) {
  const [ended] = useState(() => wasKinTeammate() && peekPairingTokenFromUrl() === null);
  const [copy] = useState(kinAccessEnded);
  const [pairAnyway, setPairAnyway] = useState(false);
  if (!ended || pairAnyway) return props.children;
  return (
    <StandalonePage>
      <StandalonePageHeader context="Avalon Flow" title={copy.title} description={copy.detail} />
      <Button variant="ghost" size="sm" className="mt-6" onClick={() => setPairAnyway(true)}>
        Pair with a token instead
      </Button>
    </StandalonePage>
  );
}
