/** The line above a Kin composer: why it can't send, or, while photos shrink, a quiet status. */
export function KinComposerNotice(props: { readonly notice: string | null }) {
  if (props.notice === null) return null;
  // `useKinComposerAttachments` gives this exact reason while photos shrink: progress, not a fault.
  return props.notice === "Preparing images" ? (
    <p role="status" className="px-1 text-xs text-muted-foreground">
      {props.notice}
    </p>
  ) : (
    <p role="alert" className="px-1 text-xs text-destructive-foreground">
      {props.notice}
    </p>
  );
}
