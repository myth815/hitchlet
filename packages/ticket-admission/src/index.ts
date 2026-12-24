export {
    prepareAdmission,
    RequestAdmission,
    type AcquireOptions,
    type AcquirePreview,
    type AcquireReceipt,
    type AcquireResult,
    type AdmissionCandidate,
    type AdmissionCommitCommand,
    type AdmissionCommitFacts,
    type AdmissionCommitOutcome,
    type AdmissionFactsPort,
    type AdmissionPreparationOptions,
    type ConsumerAdmissionFacts,
    type DirectoryAdmissionFact,
    type ImageAdmissionFacts,
    type NetworkAdmissionFacts,
    type PreparedAdmission,
    type RequestAdmissionPort,
    type StorageAdmissionFacts,
    type TicketApplicationOptions,
} from "./admission/index.js";
export { TicketCandidateMatcher } from "./admission/matching.js";
export { PlatformTicketAdmission } from "./admission/placed-platform-ticket.js";
export {
    TicketScheduler,
    type TicketSchedulerOptions,
} from "./admission/scheduler.js";
export {
    NoMatchingEnvironmentError,
    normalizeAcquireRequest,
    type AcquireNormalizationContext,
} from "./policy/admission.js";
export type {
    TicketApplication,
    TicketPlacement,
    TicketReservation,
} from "@hitchlet/contracts/ticket-admission";
