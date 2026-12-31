export {
    applyLivePlacement,
    assessCandidate,
    toolDiskPlacementBlocker,
    availability,
    type CandidateArtifact,
    type CandidateEvidence,
    type CandidateDecision,
    type PlacementRequirements,
} from "./placement.js";
export {
    assessEnvironmentPlacement,
    compareEnvironmentPlacement,
    readEnvironmentDisks,
    requiresEnvironmentBinding,
    type CandidateAssessment,
    type EnvironmentDisks,
    type EnvironmentPlacementBinding,
    type EnvironmentPlacementFacts,
    type EnvironmentReservation,
} from "./environment.js";
