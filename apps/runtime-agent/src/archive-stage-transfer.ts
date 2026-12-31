// The native Go receiver derives this same private name from the exact
// provider-issued transfer lifetime and one authenticated member name.
export function archiveStagePartialName(
  transferId: string,
  memberName: string,
) {
  return ".hitchlet-receive-" + transferId + "-" + memberName;
}
