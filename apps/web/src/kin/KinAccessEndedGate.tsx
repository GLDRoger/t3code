import { useRouteContext } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { Button } from "../components/ui/button";
import { StandalonePage, StandalonePageHeader } from "../components/ui/standalone-page";
import { peekPairingTokenFromUrl } from "../environments/primary";
import { kinAccessEnded, wasKinTeammate } from "./kinTeammateMark";

/** A Kin teammate whose session ended hears that, and whom to ask, before any pairing form. */
function KinAccessEndedGate(props: { readonly children: ReactNode }) {
  const [ended] = useState(() => wasKinTeammate() && peekPairingTokenFromUrl() === null);
  const [copy] = useState(kinAccessEnded);
  const [pairAnyway, setPairAnyway] = useState(false);
  if (!ended || pairAnyway) return props.children;
  return (
    <StandalonePage>
      <StandalonePageHeader title={copy.title} description={copy.detail} />
      <Button variant="ghost" size="sm" className="mt-6" onClick={() => setPairAnyway(true)}>
        Pair with a token instead
      </Button>
    </StandalonePage>
  );
}

/** T3's pairing page, behind the gate wherever it would ask for a pairing token. */
export function withKinAccessEndedGate(PairPage: () => ReactNode) {
  return function KinGatedPairPage() {
    const { authGateState } = useRouteContext({ from: "/pair" });
    if (authGateState?.status !== "requires-auth") return <PairPage />;
    return (
      <KinAccessEndedGate>
        <PairPage />
      </KinAccessEndedGate>
    );
  };
}
